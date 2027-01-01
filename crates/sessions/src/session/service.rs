//! The service: every session of one backend behind one lock.
//!
//! Each change is a [`transition`] under the lock; the result is published once and the [`Effects`] run after the
//! lock is released. A seat's lease doubles as the generation of its grace timer, as in the generic registry.

mod jobs;
mod seats;

use super::{
    Command, GrantId, Handle, Lease, Overlays, Refusal, Runner, Seat, SeatId, SessionState, Spawn,
    Ticket, View,
    handle::{Entry, StreamLease},
    roster::{Identity, Presence, RosterEntry, build},
    sources::Sources,
    transition::{Effects, Input, Outcome, apply_stream_in_place, transition},
};
use crate::{CursorEvent, CursorOptions, JoinLink, MAX_SESSIONS, Secret, SessionId, common};
use playback::Authority;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex, atomic::AtomicBool},
    time::Duration,
};
use tokio::{
    sync::{broadcast, watch},
    time::Instant,
};
use workspace::store::Resolution;
use workspace::{Content, ItemId, WorkspaceItem};

/// An item as the session that holds it has it.
#[derive(Clone, Debug)]
pub struct HeldItem {
    /// The item, with its recipe as stored.
    pub item: WorkspaceItem,
    /// Whether its viewer was requested: the user started it.
    pub open: bool,
    /// What it resolved to, once it has.
    pub content: Option<Content>,
}

/// The item `id` of `state`, if it has one.
fn held_item(state: &SessionState, id: ItemId) -> Option<HeldItem> {
    let parts = state.doc.workspace.parts();
    let item = parts.workspace.items.iter().find(|item| item.id == id)?;
    Some(HeldItem {
        item: item.clone(),
        open: parts.open.contains(&id),
        content: match parts.resolutions.get(&id) {
            Some(Resolution::Resolved { content, .. }) => Some(content.clone()),
            _ => None,
        },
    })
}

/// What a seat keeps out of the published state.
struct Private {
    token: Secret,
    show: Arc<AtomicBool>,
    presence: Presence,
    /// True for Owner seats admitted via a remote listener (`serve` or desktop Remote access).
    remote: bool,
}

/// Effects collected under the lock and run after it: only the starts of jobs, which may run arbitrary code.
#[derive(Default)]
pub(super) struct Deferred {
    spawn: Vec<(SessionId, Spawn)>,
}

/// What a transition gave back to the code that asked for it.
pub(super) struct Applied {
    pub outcome: Outcome,
    pub stream: Option<watch::Receiver<Authority>>,
}

/// One session as the service holds it.
pub(super) struct Live {
    pub state: Arc<SessionState>,
    tx: watch::Sender<Arc<SessionState>>,
    pub cursors: broadcast::Sender<CursorEvent>,
    roster: watch::Sender<Arc<Vec<RosterEntry>>>,
    private: BTreeMap<SeatId, Private>,
    /// Tells each open stream's holder what it may demand. Gone once the grant is released or revoked.
    streams: BTreeMap<GrantId, watch::Sender<Authority>>,
}

/// True if any roster-visible seat field (`kind`, `mode`, `present`, or seat membership) changed between two
/// snapshots. Skips rebuilding N heap-allocated roster strings on view/viewport/doc updates.
fn roster_seats_changed(
    before: &Arc<BTreeMap<SeatId, Seat>>,
    after: &Arc<BTreeMap<SeatId, Seat>>,
) -> bool {
    if Arc::ptr_eq(before, after) {
        return false;
    }
    if before.len() != after.len() {
        return true;
    }
    before
        .iter()
        .zip(after.iter())
        .any(|((id_a, a), (id_b, b))| {
            id_a != id_b || a.kind != b.kind || a.mode() != b.mode() || a.present != b.present
        })
}

/// Applies `input` in place when `state` is uniquely owned and `input` only mutates tickets/grants; otherwise falls
/// back to [`transition`] and replaces `*state`. Returns `(visibly_changed, effects)`.
fn apply_to(state: &mut Arc<SessionState>, input: Input) -> Result<(bool, Effects), Refusal> {
    if state.ended.is_some() {
        return Err(Refusal::SeatGone);
    }
    let stream_only = matches!(
        input,
        Input::Redeem { .. }
            | Input::Release { .. }
            | Input::Command {
                command: Command::RequestTicket(..),
                ..
            }
    );
    if stream_only && let Some(unique) = Arc::get_mut(state) {
        return Ok((false, apply_stream_in_place(unique, input)?));
    }
    let old_rev = state.revision;
    let (next, fx) = transition(state, input)?;
    let changed = next.revision != old_rev;
    *state = Arc::new(next);
    Ok((changed, fx))
}

impl Live {
    /// Runs the transition and installs its state. Revocations, new authority and cancellations take effect before
    /// the state is published, still under the lock, so nobody sees the new state while a stream or a job still
    /// follows the old one; only the starts of jobs are deferred.
    fn apply(&mut self, input: Input, deferred: &mut Deferred) -> Result<Applied, Refusal> {
        let released = match &input {
            Input::Release { grant } => Some(*grant),
            _ => None,
        };
        let prev_seats = Arc::clone(&self.state.seats);
        let (changed, effects) = apply_to(&mut self.state, input)?;
        let Effects {
            spawn,
            cancel,
            revoke,
            retarget,
            outcome,
        } = effects;
        let stream = match &outcome {
            Outcome::Opened {
                grant, authority, ..
            } => {
                let (tx, rx) = watch::channel(*authority);
                self.streams.insert(*grant, tx);
                Some(rx)
            }
            Outcome::None | Outcome::Seated { .. } | Outcome::ViewRefused(_) => None,
        };
        for grant in revoke {
            // The sender goes with the grant, so `Revoked` is the last value its holders will ever see.
            if let Some(tx) = self.streams.remove(&grant) {
                tx.send_replace(Authority::Revoked);
            }
        }
        if let Some(grant) = released {
            // A released grant has no holder left to tell.
            self.streams.remove(&grant);
        }
        for (grant, authority) in retarget {
            if let Some(tx) = self.streams.get(&grant) {
                tx.send_replace(authority);
            }
        }
        for token in cancel {
            token.cancel();
        }
        deferred
            .spawn
            .extend(spawn.into_iter().map(|spawn| (self.state.id, spawn)));
        if self.state.seats.len() < self.private.len() {
            let gone: Vec<SeatId> = self
                .private
                .keys()
                .filter(|seat| !self.state.seats.contains_key(seat))
                .copied()
                .collect();
            for seat in gone {
                // The seat's token dies with it, so nothing can resume it.
                self.private.remove(&seat);
                self.hide_cursor(seat);
            }
        }
        if changed {
            self.tx.send_replace(Arc::clone(&self.state));
            if roster_seats_changed(&prev_seats, &self.state.seats) {
                self.publish_roster();
            }
        }
        Ok(Applied { outcome, stream })
    }

    /// Publishes the roster of the state and the seats' presence, if it differs from the last one.
    pub fn publish_roster(&self) {
        let next = build(&self.state, |seat| {
            self.private.get(&seat).map(|private| &private.presence)
        });
        self.roster.send_if_modified(|current| {
            let changed = **current != next;
            if changed {
                *current = Arc::new(next);
            }
            changed
        });
    }

    /// Tells the others a seat's cursor is gone. No receivers only means everyone else is gone.
    pub fn hide_cursor(&self, seat: SeatId) {
        let _ = self.cursors.send(CursorEvent {
            participant: seat,
            at: None,
        });
    }

    /// The identity a seat gets when it first sits down: what no seat here has.
    fn new_identity(&self) -> Identity {
        Identity::next(
            self.private
                .values()
                .map(|private| &private.presence.identity),
        )
    }

    /// Gives `seat` a connection with a new token, keeping its `identity`, and publishes the roster.
    fn enter(
        &mut self,
        seat: SeatId,
        lease: Lease,
        options: CursorOptions,
        identity: Identity,
        remote: bool,
    ) -> Entry {
        let entry = Entry {
            lease,
            token: Secret::generate(),
            show: Arc::new(AtomicBool::new(options.show)),
            share: Arc::new(AtomicBool::new(options.share)),
            rx: self.tx.subscribe(),
            roster: self.roster.subscribe(),
        };
        let private = Private {
            token: entry.token.clone(),
            show: Arc::clone(&entry.show),
            presence: Presence {
                identity,
                share: Arc::clone(&entry.share),
            },
            remote,
        };
        self.private.insert(seat, private);
        self.publish_roster();
        entry
    }
}

pub(super) struct Inner {
    pub(super) sessions: Mutex<HashMap<SessionId, Live>>,
    grace: Duration,
    runner: Arc<dyn Runner>,
    epoch: Instant,
    pub(super) sources: Sources,
    /// What `list` answers, as it was last published; see [`Service::listing_revisions`].
    pub(super) listed: super::listing::Listed,
}

/// Every session of one backend.
pub struct Service {
    pub(super) inner: Arc<Inner>,
}

impl Clone for Service {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

pub(super) type Sessions = HashMap<SessionId, Live>;

/// Applies `input` to session `id`, and takes the session out of the service once it has ended.
pub(super) fn apply(
    sessions: &mut Sessions,
    id: SessionId,
    input: Input,
    deferred: &mut Deferred,
) -> Result<Applied, Refusal> {
    let live = sessions.get_mut(&id).ok_or(Refusal::SeatGone)?;
    let applied = live.apply(input, deferred)?;
    if live.state.ended.is_some() {
        sessions.remove(&id);
    }
    Ok(applied)
}

impl Service {
    /// An empty service. Seats keep their place for `grace` after their connection drops; `runner` runs the jobs
    /// sessions ask for.
    pub fn new(grace: Duration, runner: Arc<dyn Runner>) -> Self {
        Self {
            inner: Arc::new(Inner {
                sessions: Mutex::new(HashMap::new()),
                grace,
                runner,
                epoch: Instant::now(),
                sources: Sources::default(),
                listed: super::listing::Listed::default(),
            }),
        }
    }

    /// The server's clock in microseconds: monotonic, counted from the service's start. The time every
    /// `ClockIntent` and time sync is stamped in.
    pub fn now_us(&self) -> i64 {
        i64::try_from(self.inner.epoch.elapsed().as_micros()).unwrap_or(i64::MAX)
    }

    /// Runs `change` on the sessions under the lock, then the effects it deferred once the lock is released.
    pub(super) fn locked<R>(&self, change: impl FnOnce(&mut Sessions, &mut Deferred) -> R) -> R {
        self.changing(true, change)
    }

    pub(super) fn changing<R>(
        &self,
        listed: bool,
        change: impl FnOnce(&mut Sessions, &mut Deferred) -> R,
    ) -> R {
        let mut deferred = Deferred::default();
        let mut sessions = common::locked(&self.inner.sessions);
        let result = change(&mut sessions, &mut deferred);
        if listed {
            self.publish_listing(&sessions);
        }
        drop(sessions);
        self.run(deferred);
        result
    }

    /// The item `id` if the session `session` holds it.
    pub fn find_item_in(&self, session: SessionId, id: ItemId) -> Option<HeldItem> {
        let sessions = common::locked(&self.inner.sessions);
        sessions
            .get(&session)
            .and_then(|live| held_item(&live.state, id))
    }

    /// The session `link` (`<id>.<secret>`) admits a Guest to, if it is shared now with plugin views allowed. The
    /// secret is compared in constant time.
    pub fn plugin_view_session(&self, link: &str) -> Option<SessionId> {
        let link: JoinLink = link.parse().ok()?;
        let sessions = common::locked(&self.inner.sessions);
        let state = &sessions.get(&link.session)?.state;
        let sharing = state.sharing.as_ref()?;
        (state.ended.is_none() && sharing.plugin_views && sharing.link.secret == link.secret)
            .then_some(link.session)
    }

    /// Compare every seat token. Rotating a join link does not cut off Guests already seated.
    fn token_seat(&self, token: &str) -> Option<(Arc<SessionState>, SeatId)> {
        let sessions = common::locked(&self.inner.sessions);
        let mut found = None;
        for live in sessions.values() {
            for (id, private) in &live.private {
                if private.token.matches(token) {
                    found = Some((Arc::clone(&live.state), *id));
                }
            }
        }
        found
    }

    /// The session a seated participant may read plugin views from with its current resume token.
    pub fn plugin_view_seat_session(&self, token: &str) -> Option<SessionId> {
        let (state, _) = self.token_seat(token)?;
        (state.ended.is_none() && state.sharing.as_ref()?.plugin_views).then_some(state.id)
    }

    /// Admits a connected Guest to inspect objects. Recheck the same seat and lease before delivering
    /// the result, without holding the resume token or scanning every session again.
    pub fn guest_inspection(&self, token: &str) -> Option<(SessionId, impl Fn() -> bool + use<>)> {
        let (state, id) = self.token_seat(token)?;
        let seat = state.seats.get(&id)?;
        seat.kind.sharing()?;
        let lease = seat.lease;
        let current = self.subscribe(state.id)?;
        let allowed = move || {
            let state = current.borrow();
            state.seats.get(&id).is_some_and(|seat| seat.present)
                && super::authorize::may_inspect(&state, id, lease)
        };
        allowed().then_some((state.id, allowed))
    }

    /// The session's state as it changes, or `None` for a session that is gone. The last value stays readable after
    /// the session ends.
    pub fn subscribe(&self, id: SessionId) -> Option<watch::Receiver<Arc<SessionState>>> {
        common::locked(&self.inner.sessions)
            .get(&id)
            .map(|live| live.tx.subscribe())
    }

    /// Spends `ticket`, once, into a stream the caller holds until it drops the lease.
    pub fn redeem(&self, ticket: &Ticket) -> Result<StreamLease, Refusal> {
        let (session, grant, authority, content, entry, matching, owner) =
            self.locked(|sessions, deferred| {
                let id = sessions
                    .iter()
                    .find(|(_, live)| live.state.has_ticket(ticket))
                    .map(|(id, _)| *id)
                    .ok_or(Refusal::BadTicket)?;
                let input = Input::Redeem {
                    ticket: ticket.clone(),
                    now: Instant::now(),
                };
                let applied = apply(sessions, id, input, deferred)?;
                match (applied.outcome, applied.stream) {
                    (
                        Outcome::Opened {
                            grant,
                            content,
                            entry,
                            matching,
                            owner,
                            ..
                        },
                        Some(authority),
                    ) => Ok((id, grant, authority, content, entry, matching, owner)),
                    _ => Err(Refusal::BadTicket),
                }
            })?;
        let inspect_service = self.clone();
        let inspection = Arc::new(move || {
            inspect_service.quietly(|sessions| {
                sessions
                    .get(&session)
                    .is_some_and(|live| live.state.inspection_allowed(grant))
            })
        });
        let service = self.clone();
        Ok(StreamLease::new(
            (session, grant),
            authority,
            *content,
            entry.map(|entry| *entry),
            matching,
            (owner, inspection),
            move || {
                service.locked(|sessions, deferred| {
                    // A session that already ended has released everything.
                    let _ = apply(sessions, session, Input::Release { grant }, deferred);
                });
            },
        ))
    }
}
