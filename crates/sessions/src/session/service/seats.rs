//! Seating participants in a session: creating, joining, attaching, resuming, disconnecting, and revoking remote Owners.

use super::{
    CursorOptions, Handle, Input, JoinLink, Lease, Live, MAX_SESSIONS, Outcome, Overlays, Refusal,
    SeatId, Secret, Service, SessionId, SessionState, View, apply,
};
use crate::{common, cursors::CURSOR_BACKLOG, session::state::SeatKind};
use std::{
    collections::BTreeMap,
    sync::{Arc, atomic::Ordering},
};
use tokio::sync::{broadcast, watch};

impl Service {
    /// Starts a session for a new window. Its first Owner seat is the returned handle; nothing is shared.
    /// The Presenter View starts with `overlays`.
    /// Refused with [`Refusal::Full`] at [`MAX_SESSIONS`], counted under the same lock that inserts, so
    /// sessions in their grace period hold a place.
    pub fn create(&self, cursors: CursorOptions, overlays: Overlays) -> Result<Handle, Refusal> {
        self.create_with(cursors, overlays, false)
    }

    /// Starts a session for a remote Owner connection.
    pub fn create_remote(
        &self,
        cursors: CursorOptions,
        overlays: Overlays,
    ) -> Result<Handle, Refusal> {
        self.create_with(cursors, overlays, true)
    }

    fn create_with(
        &self,
        cursors: CursorOptions,
        overlays: Overlays,
        remote: bool,
    ) -> Result<Handle, Refusal> {
        let mut sessions = common::locked(&self.inner.sessions);
        if sessions.len() >= MAX_SESSIONS {
            return Err(Refusal::Full);
        }
        let id = loop {
            let id = SessionId::generate();
            if !sessions.contains_key(&id) {
                break id;
            }
        };
        let mut state = SessionState::new(id);
        state.presenter = Arc::new(View {
            overlays,
            ..View::default()
        });
        let seat = state.seat_owner();
        let state = Arc::new(state);
        let mut live = Live {
            tx: watch::channel(Arc::clone(&state)).0,
            state,
            cursors: broadcast::channel(CURSOR_BACKLOG).0,
            roster: watch::channel(Arc::default()).0,
            private: BTreeMap::new(),
            streams: BTreeMap::new(),
        };
        let identity = live.new_identity();
        let entry = live.enter(seat, Lease(0), cursors, identity, remote);
        sessions.insert(id, live);
        self.publish_listing(&sessions);
        Ok(Handle::new(self.clone(), id, seat, entry))
    }

    /// Seats a Guest in the session the link opens, if its secret is the current one.
    pub fn join(&self, link: &JoinLink, cursors: CursorOptions) -> Result<Handle, Refusal> {
        self.seat(
            link.session,
            Input::Join {
                secret: Some(link.secret.clone()),
            },
            cursors,
            false,
        )
    }

    /// Seats an Owner in session `id`.
    pub fn attach(&self, id: SessionId, cursors: CursorOptions) -> Result<Handle, Refusal> {
        self.seat(id, Input::Attach, cursors, false)
    }

    /// Seats a remote Owner in session `id`.
    pub fn attach_remote(&self, id: SessionId, cursors: CursorOptions) -> Result<Handle, Refusal> {
        self.seat(id, Input::Attach, cursors, true)
    }

    /// Evicts every remote Owner seat across all sessions: closes its socket, invalidates its resume token, and
    /// revokes its playback leases. Local Owner seats and Guest seats are untouched.
    pub fn revoke_remote_owners(&self) {
        self.locked(|sessions, deferred| {
            let doomed: Vec<(SessionId, SeatId, Lease)> = sessions
                .iter()
                .flat_map(|(id, live)| {
                    live.state.seats.iter().filter_map(move |(seat_id, seat)| {
                        let remote = live.private.get(seat_id).is_some_and(|p| p.remote);
                        (seat.kind == SeatKind::Owner && remote)
                            .then_some((*id, *seat_id, seat.lease))
                    })
                })
                .collect();
            for (id, seat, lease) in doomed {
                let _ = apply(sessions, id, Input::Leave { seat, lease }, deferred);
            }
        });
    }

    fn seat(
        &self,
        id: SessionId,
        input: Input,
        cursors: CursorOptions,
        remote: bool,
    ) -> Result<Handle, Refusal> {
        self.locked(|sessions, deferred| {
            let applied = apply(sessions, id, input, deferred)?;
            let Outcome::Seated { seat, lease } = applied.outcome else {
                return Err(Refusal::SeatGone);
            };
            let live = sessions.get_mut(&id).ok_or(Refusal::SeatGone)?;
            let identity = live.new_identity();
            let entry = live.enter(seat, lease, cursors, identity, remote);
            Ok(Handle::new(self.clone(), id, seat, entry))
        })
    }

    /// Takes back the seat that holds `token`, within its grace period or while another connection still has it.
    /// The old connection is replaced, its streams end, the old token dies, and the returned handle carries the new
    /// one.
    pub fn resume(&self, token: &Secret) -> Result<Handle, Refusal> {
        self.locked(|sessions, deferred| {
            // Compares every token, so the time taken does not say how many leading digits matched.
            let mut found = None;
            for (session, live) in sessions.iter() {
                for (seat, private) in &live.private {
                    if private.token == *token {
                        found = Some((*session, *seat));
                    }
                }
            }
            let (id, seat) = found.ok_or(Refusal::SeatGone)?;
            apply(sessions, id, Input::Resume { seat }, deferred)?;
            let live = sessions.get_mut(&id).ok_or(Refusal::SeatGone)?;
            let lease = live
                .state
                .seats
                .get(&seat)
                .map(|seat| seat.lease)
                .ok_or(Refusal::SeatGone)?;
            let private = live.private.get(&seat).ok_or(Refusal::SeatGone)?;
            let options = CursorOptions {
                show: private.show.load(Ordering::Relaxed),
                share: private.presence.share.load(Ordering::Relaxed),
            };
            let identity = private.presence.identity;
            let remote = private.remote;
            let entry = live.enter(seat, lease, options, identity, remote);
            Ok(Handle::new(self.clone(), id, seat, entry))
        })
    }

    /// The seat's connection dropped: it is away for the grace period, then loses its seat (the last Owner seat ending
    /// the session). Does nothing for a lease that was replaced.
    pub(in super::super) fn disconnect(&self, session: SessionId, seat: SeatId, lease: Lease) {
        let away = self.locked(|sessions, deferred| {
            let input = Input::Disconnect { seat, lease };
            let away = apply(sessions, session, input, deferred).is_ok();
            if let Some(live) = sessions.get(&session).filter(|_| away) {
                live.hide_cursor(seat);
            }
            away
        });
        if away {
            let service = self.clone();
            common::after(self.inner.grace, move || {
                service.locked(|sessions, deferred| {
                    let input = Input::GraceExpired { seat, lease };
                    // A refusal means the seat came back or is gone.
                    let _ = apply(sessions, session, input, deferred);
                });
            });
        }
    }
}
