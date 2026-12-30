//! What a connection holds: a seat's [`Handle`] with its [`Feed`], and a stream's [`StreamLease`].

use super::{
    Command, GrantId, Lease, Refusal, SeatId, SessionState, Ticket,
    roster::RosterEntry,
    service::{Service, Sessions, apply},
    streams::MAX_STREAMS_PER_SEAT,
    transition::{Fresh, Input, Outcome},
    views::View,
};
use crate::{CursorOptions, CursorPoint, Cursors, EndReason, Secret, SessionId};
use playback::Authority;
use scene::matching::MatchPolicy;
use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{broadcast, watch};
use workspace::Entry as ContentEntry;
use workspace::store::{DocCommand, Resolution, WorkspaceState};
use workspace::{Content, ItemId, Watch};

/// What a new or resumed handle needs.
pub(super) struct Entry {
    pub lease: Lease,
    pub token: Secret,
    pub show: Arc<AtomicBool>,
    pub share: Arc<AtomicBool>,
    pub rx: watch::Receiver<Arc<SessionState>>,
    pub roster: watch::Receiver<Arc<Vec<RosterEntry>>>,
}

/// What a command answered with, once allowed.
#[derive(Debug)]
pub enum Reply {
    /// Done.
    Done,
    /// The ticket asked for. Its holder presents it once to open the stream.
    Ticket(Ticket),
}

/// One seat's connection. Dropping it disconnects the seat: it is away for the grace period.
pub struct Handle {
    service: Service,
    session: SessionId,
    seat: SeatId,
    lease: Lease,
    token: Secret,
    show: Arc<AtomicBool>,
    share: Arc<AtomicBool>,
    rx: watch::Receiver<Arc<SessionState>>,
    roster: watch::Receiver<Arc<Vec<RosterEntry>>>,
}

impl Handle {
    pub(super) fn new(service: Service, session: SessionId, seat: SeatId, entry: Entry) -> Self {
        Self {
            service,
            session,
            seat,
            lease: entry.lease,
            token: entry.token,
            show: entry.show,
            share: entry.share,
            rx: entry.rx,
            roster: entry.roster,
        }
    }

    /// This seat.
    pub fn seat(&self) -> SeatId {
        self.seat
    }

    /// The session this seat is in.
    pub fn session(&self) -> SessionId {
        self.session
    }

    /// The lease this connection holds.
    pub fn lease(&self) -> Lease {
        self.lease
    }

    /// Takes this seat back after a disconnect, once. Resuming replaces it with a new token.
    pub fn resume_token(&self) -> &Secret {
        &self.token
    }

    /// The latest published state of the session.
    pub fn state(&self) -> Arc<SessionState> {
        Arc::clone(&self.rx.borrow())
    }

    /// This seat's feed of the session's state, starting at the latest.
    pub fn feed(&self) -> Feed {
        let mut rx = self.rx.clone();
        rx.mark_unchanged();
        Feed {
            rx,
            seat: self.seat,
            lease: self.lease,
            ended: None,
        }
    }

    /// Asks for `command` as this seat. Carried releases commit even when admission is refused.
    pub fn command(&self, command: Command) -> Result<Reply, Refusal> {
        self.command_with_sources(command, None)
    }

    /// Like [`Self::command`], installing the staged read's watch only if the command commits new Content.
    pub fn command_with_sources(
        &self,
        command: Command,
        sources: Option<(ItemId, Watch)>,
    ) -> Result<Reply, Refusal> {
        let fresh = Fresh::now();
        let ticket = Ticket(fresh.secret.clone());
        let wants_ticket = matches!(command, Command::RequestTicket(..));
        let input = Input::Command {
            seat: self.seat,
            lease: self.lease,
            command,
            fresh,
        };
        self.service.locked(|sessions, deferred| {
            if let Input::Command {
                command: Command::RequestTicket(_, release),
                ..
            } = &input
            {
                if release.len() > MAX_STREAMS_PER_SEAT {
                    return Err(Refusal::Invalid);
                }
                if !release.is_empty() {
                    // Cleanup belongs to the current lease, independently of the successor's stream rights.
                    let _ = apply(
                        sessions,
                        self.session,
                        Input::ReleaseStreams {
                            seat: self.seat,
                            lease: self.lease,
                            viewers: release.clone(),
                        },
                        deferred,
                    );
                }
            }
            // A name-only edit keeps the old Content, including any change seen on the first of two polls.
            let generation = |sessions: &Sessions, item: &ItemId| {
                let workspace = &sessions.get(&self.session)?.state.doc.workspace;
                match workspace.resolutions.get(item)? {
                    Resolution::Resolved { generation, .. } => Some(*generation),
                    _ => None,
                }
            };
            let before = sources
                .as_ref()
                .and_then(|(item, _)| generation(sessions, item));
            let applied = apply(sessions, self.session, input, deferred)?;
            if let Some((item, watch)) = sources
                && let Some(after) = generation(sessions, &item)
                && Some(after) != before
            {
                self.service.record_sources(self.session, item, watch);
            }
            Ok(applied)
        })?;
        Ok(if wants_ticket {
            Reply::Ticket(ticket)
        } else {
            Reply::Done
        })
    }

    /// Commits a file operation against the workspace seen before its I/O. Returns false if another
    /// Owner changed the persisted state. Resolving items or opening viewers does not invalidate it.
    pub fn commit_workspace(
        &self,
        before: &WorkspaceState,
        command: DocCommand,
    ) -> Result<bool, Refusal> {
        let fresh = Fresh::now();
        self.service.locked(|sessions, deferred| {
            let live = sessions.get(&self.session).ok_or(Refusal::SeatGone)?;
            let current = &live.state.doc.workspace;
            // An unchanged document can share the entire workspace, including a large saved snapshot.
            if !std::ptr::eq(current, before)
                && (current.epoch != before.epoch
                    || current.file != before.file
                    || current.workspace != before.workspace
                    || current.saved != before.saved)
            {
                return Ok(false);
            }
            let input = Input::Command {
                seat: self.seat,
                lease: self.lease,
                command: Command::Content(command),
                fresh,
            };
            apply(sessions, self.session, input, deferred)?;
            Ok(true)
        })
    }

    /// Sets this seat's view, from the View lane. A refused view still settles its `seq`, so the client stops
    /// showing it.
    pub fn view(&self, view: View, seq: u64) -> Result<(), Refusal> {
        let input = Input::View {
            seat: self.seat,
            lease: self.lease,
            view,
            seq,
            now_us: self.service.now_us(),
        };
        let applied = self
            .service
            .locked_view(|sessions, deferred| apply(sessions, self.session, input, deferred))?;
        match applied.outcome {
            Outcome::ViewRefused(refusal) => Err(refusal),
            Outcome::None | Outcome::Seated { .. } | Outcome::Opened { .. } => Ok(()),
        }
    }

    /// Who is in the session, oldest first: the latest roster, and a signal when it changes. It changes with the
    /// seats, their modes and presence, and with a seat's "share" cursor option; cursors do not touch it.
    pub fn roster(&self) -> watch::Receiver<Arc<Vec<RosterEntry>>> {
        self.roster.clone()
    }

    /// Other seats' cursor events, filtered by this seat's "show" option.
    pub fn cursors(&self) -> Cursors {
        let rx = self
            .service
            .locked(|sessions, _| {
                sessions
                    .get(&self.session)
                    .map(|live| live.cursors.subscribe())
            })
            // The session ended: a receiver whose sender is gone reports the end.
            .unwrap_or_else(|| broadcast::channel(1).1);
        Cursors {
            rx,
            you: self.seat,
            show: Arc::clone(&self.show),
        }
    }

    /// Tells the others where this seat's cursor is, or hides it (`None`). Nothing is sent while "share" is off.
    pub fn move_cursor(&self, at: Option<CursorPoint>) {
        if !self.share.load(Ordering::Relaxed) {
            return;
        }
        self.service.quietly(|sessions| {
            let Some(live) = sessions.get(&self.session) else {
                return;
            };
            let current = live.state.seats.get(&self.seat);
            if current.is_some_and(|seat| seat.lease == self.lease) {
                // No receivers only means everyone else is gone.
                let _ = live.cursors.send(crate::CursorEvent {
                    participant: self.seat,
                    at,
                });
            }
        });
    }

    /// Changes what this seat shows and receives. Switching "share" off hides the seat's cursor once.
    pub fn set_cursor_options(&self, options: CursorOptions) {
        self.show.store(options.show, Ordering::Relaxed);
        let was_sharing = self.share.swap(options.share, Ordering::Relaxed);
        if was_sharing != options.share {
            self.service.quietly(|sessions| {
                if let Some(live) = sessions.get(&self.session) {
                    live.publish_roster();
                    if !options.share {
                        live.hide_cursor(self.seat);
                    }
                }
            });
        }
    }

    /// Leaves at once; the seat is not kept for the grace period. The owner leaving ends the session.
    pub fn leave(self) {
        let input = Input::Leave {
            seat: self.seat,
            lease: self.lease,
        };
        // A refusal means the seat was replaced or is gone already.
        let _ = self
            .service
            .locked(|sessions, deferred| apply(sessions, self.session, input, deferred));
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.service.disconnect(self.session, self.seat, self.lease);
    }
}

/// One step of a seat's feed.
#[derive(Clone, Debug)]
pub enum Change {
    /// The session changed in a way some seat can see. The caller projects what this seat may see of it.
    State(Arc<SessionState>),
    /// The feed is over: close the socket.
    Ended(EndReason),
}

/// A seat's feed of session states, latest only: a slow reader skips intermediate revisions.
pub struct Feed {
    rx: watch::Receiver<Arc<SessionState>>,
    seat: SeatId,
    lease: Lease,
    ended: Option<EndReason>,
}

impl Feed {
    /// The latest state, which counts as seen. Send this first, then wait on [`next`](Self::next).
    pub fn current(&mut self) -> Change {
        let state = Arc::clone(&self.rx.borrow_and_update());
        self.derive(state)
    }

    /// Waits for the next state. After the session ends, the seat leaves it, or a newer connection replaces this
    /// seat, it returns the end at once, every time.
    pub async fn next(&mut self) -> Change {
        if self.ended.is_none() && self.rx.changed().await.is_err() {
            self.ended = Some(EndReason::Stopped);
        }
        if let Some(reason) = self.ended {
            return Change::Ended(reason);
        }
        let state = Arc::clone(&self.rx.borrow_and_update());
        self.derive(state)
    }

    fn derive(&mut self, state: Arc<SessionState>) -> Change {
        let ended = match state.seats.get(&self.seat) {
            Some(seat) if seat.lease != self.lease => Some(EndReason::Replaced),
            Some(_) => state.ended,
            None => Some(state.ended.unwrap_or(EndReason::Stopped)),
        };
        match ended {
            Some(reason) => {
                self.ended = Some(reason);
                Change::Ended(reason)
            }
            None => Change::State(state),
        }
    }
}

/// One authorized stream. Dropping it releases the grant.
pub struct StreamLease {
    session: SessionId,
    grant: GrantId,
    authority: watch::Receiver<Authority>,
    content: Content,
    entry: Option<ContentEntry>,
    matching: BTreeMap<String, MatchPolicy>,
    owner: bool,
    inspection: Arc<dyn Fn() -> bool + Send + Sync>,
    release: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl StreamLease {
    /// A stream of the Session's `grant`.
    pub(super) fn new(
        (session, grant): (SessionId, GrantId),
        authority: watch::Receiver<Authority>,
        content: Content,
        entry: Option<ContentEntry>,
        matching: BTreeMap<String, MatchPolicy>,
        (owner, inspection): (bool, Arc<dyn Fn() -> bool + Send + Sync>),
        release: impl FnOnce() + Send + Sync + 'static,
    ) -> Self {
        Self {
            session,
            grant,
            authority,
            content,
            entry,
            matching,
            owner,
            inspection,
            release: Some(Box::new(release)),
        }
    }

    /// The Session the stream belongs to.
    pub fn session(&self) -> SessionId {
        self.session
    }

    /// Names the grant.
    pub fn grant(&self) -> GrantId {
        self.grant
    }

    /// The Content the stream carries, as it was resolved when the ticket was redeemed.
    pub fn content(&self) -> &Content {
        &self.content
    }

    /// The entry of [`content`](Self::content) the stream plays, as it was resolved when the ticket was redeemed;
    /// `None` for a live video, which has none.
    pub fn entry(&self) -> Option<&ContentEntry> {
        self.entry.as_ref()
    }

    /// How the workspace says each lane matches its records to frames, by the lane's slot, as it was when the ticket
    /// was redeemed; a lane without an entry is at the defaults.
    pub fn matching(&self) -> &BTreeMap<String, MatchPolicy> {
        &self.matching
    }

    /// Whether the holder's seat was an Owner's when the ticket was redeemed. What an Owner may learn and run follows
    /// from it.
    pub fn owner(&self) -> bool {
        self.owner
    }

    /// Reads current inspection permission; a released or revoked grant always refuses.
    pub fn inspection_permission(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        self.inspection.clone()
    }

    /// What the holder may demand, now and as it changes. [`Authority::Revoked`] is final.
    pub fn authority(&self) -> watch::Receiver<Authority> {
        self.authority.clone()
    }
}

impl Drop for StreamLease {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}
