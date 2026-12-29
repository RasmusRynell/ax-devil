//! Stream authority: tickets, grants, and the re-check that keeps them honest.
//!
//! A seat asks for a ticket naming a stream; the stream's own connection redeems it once and gets a grant. Every
//! transition re-authorizes every ticket and grant, so one that no longer passes is removed in the same step and
//! reported in the transition's effects.

use super::{
    ContentRef, GrantId, Lease, Refusal, SeatId, SeatKind, SessionState, SharingGen, Use,
    authorize::{authorize, authorize_stream, open_stream},
    layout::ViewerId,
    transition::{Effects, Fresh, Outcome},
};
use crate::Secret;
use playback::Authority;
use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    str::FromStr,
    sync::Arc,
    time::Duration,
};
use tokio::time::Instant;

/// How long a ticket can be redeemed.
pub const TICKET_TTL: Duration = Duration::from_secs(10);
/// The most streams (granted and still ticketed) one seat holds.
pub(super) const MAX_STREAMS_PER_SEAT: usize = 8;
/// The most streams the whole session holds (1,000+ viewers with multiple panes each).
const MAX_STREAMS_PER_SESSION: usize = 8192;

/// A bearer ticket for one stream: 128 random bits, single use, never put in a URL or a log.
#[derive(Clone, PartialEq, Eq)]
pub struct Ticket(pub(super) Secret);

impl fmt::Debug for Ticket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Ticket(..)")
    }
}

/// The 32 hex digits a ticket travels as.
impl fmt::Display for Ticket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl FromStr for Ticket {
    type Err = Refusal;

    fn from_str(text: &str) -> Result<Self, Refusal> {
        text.parse::<Secret>()
            .map(Self)
            .map_err(|_| Refusal::BadTicket)
    }
}

/// A ticket issued and not yet redeemed, bound to the seat, lease and sharing it was asked by and to one stream.
#[derive(Clone, Debug)]
pub(super) struct PendingTicket {
    secret: Secret,
    seat: SeatId,
    lease: Lease,
    sharing: Option<SharingGen>,
    key: ContentRef,
    expires: Instant,
}

/// One authorized stream, held by the connection that redeemed its ticket.
#[derive(Clone, Debug)]
pub(super) struct Grant {
    seat: SeatId,
    lease: Lease,
    sharing: Option<SharingGen>,
    key: ContentRef,
    /// What the holder was last told it may demand.
    authority: Authority,
}

/// Active stream grants, indexed by id and by `(seat, viewer)` so per-seat lookup and replacement stay `O(log N)`.
#[derive(Clone, Debug, Default)]
pub(super) struct GrantStore {
    by_id: BTreeMap<GrantId, Grant>,
    by_seat: BTreeMap<(SeatId, ViewerId), GrantId>,
}

impl GrantStore {
    pub(super) fn len(&self) -> usize {
        self.by_id.len()
    }

    pub(super) fn contains(&self, id: GrantId) -> bool {
        self.by_id.contains_key(&id)
    }

    pub(super) fn get(&self, id: GrantId) -> Option<&Grant> {
        self.by_id.get(&id)
    }

    pub(super) fn insert(&mut self, id: GrantId, grant: Grant) {
        self.by_seat.insert((grant.seat, grant.key.viewer), id);
        self.by_id.insert(id, grant);
    }

    pub(super) fn remove(&mut self, id: GrantId) -> Option<Grant> {
        let grant = self.by_id.remove(&id)?;
        if self.by_seat.get(&(grant.seat, grant.key.viewer)) == Some(&id) {
            self.by_seat.remove(&(grant.seat, grant.key.viewer));
        }
        Some(grant)
    }

    fn remove_for(&mut self, seat: SeatId, viewer: ViewerId) -> Option<GrantId> {
        let id = self.by_seat.remove(&(seat, viewer))?;
        self.by_id.remove(&id);
        Some(id)
    }

    fn count_for(&self, seat: SeatId) -> usize {
        self.by_seat
            .range((seat, ViewerId(0))..=(seat, ViewerId(u32::MAX)))
            .count()
    }
}

/// Pending stream tickets, indexed by secret (`O(1)` redeem/lookup) and by `(seat, viewer)` (`O(log N)` replacement).
#[derive(Clone, Debug, Default)]
pub(super) struct TicketStore {
    by_secret: HashMap<Secret, PendingTicket>,
    by_seat: BTreeMap<(SeatId, ViewerId), Secret>,
}

impl TicketStore {
    pub(super) fn len(&self) -> usize {
        self.by_secret.len()
    }

    fn contains(&self, secret: &Secret) -> bool {
        self.by_secret.contains_key(secret)
    }

    fn insert(&mut self, ticket: PendingTicket) {
        self.by_seat
            .insert((ticket.seat, ticket.key.viewer), ticket.secret.clone());
        self.by_secret.insert(ticket.secret.clone(), ticket);
    }

    fn remove(&mut self, secret: &Secret) -> Option<PendingTicket> {
        let ticket = self.by_secret.remove(secret)?;
        if self.by_seat.get(&(ticket.seat, ticket.key.viewer)) == Some(secret) {
            self.by_seat.remove(&(ticket.seat, ticket.key.viewer));
        }
        Some(ticket)
    }

    fn remove_for(&mut self, seat: SeatId, viewer: ViewerId) {
        if let Some(secret) = self.by_seat.remove(&(seat, viewer)) {
            self.by_secret.remove(&secret);
        }
    }

    fn count_for(&self, seat: SeatId) -> usize {
        self.by_seat
            .range((seat, ViewerId(0))..=(seat, ViewerId(u32::MAX)))
            .count()
    }

    fn prune_expired(&mut self, now: Instant) {
        let expired: Vec<(Secret, SeatId, ViewerId)> = self
            .by_secret
            .values()
            .filter(|ticket| ticket.expires <= now)
            .map(|ticket| (ticket.secret.clone(), ticket.seat, ticket.key.viewer))
            .collect();
        for (secret, seat, viewer) in expired {
            self.by_secret.remove(&secret);
            if self.by_seat.get(&(seat, viewer)) == Some(&secret) {
                self.by_seat.remove(&(seat, viewer));
            }
        }
    }
}

impl SessionState {
    /// Whether some ticket of this session is `ticket`.
    pub(super) fn has_ticket(&self, ticket: &Ticket) -> bool {
        self.tickets.contains(&ticket.0)
    }

    /// Current object-detail permission for one live stream grant, derived from its seat and view.
    pub(super) fn inspection_allowed(&self, id: GrantId) -> bool {
        let Some(grant) = self.grants.get(id) else {
            return false;
        };
        if authority_now(self, grant).is_none() {
            return false;
        }
        match super::authorize::standing(self, grant.seat, grant.lease) {
            Ok(super::authorize::Standing::Owner) => true,
            Ok(super::authorize::Standing::Exploring) => self
                .seats
                .get(&grant.seat)
                .and_then(|seat| seat.view.as_ref())
                .is_some_and(|view| view.overlays.object_details),
            Ok(super::authorize::Standing::Watching | super::authorize::Standing::Following) => {
                self.presenter.overlays.object_details
            }
            Err(_) => false,
        }
    }

    fn streams_of(&self, seat: SeatId) -> usize {
        self.grants.count_for(seat) + self.tickets.count_for(seat)
    }
}

/// Issues a ticket whose secret is `fresh.secret`, if `seat` may receive `key` and has room for another stream.
/// All fallible checks run before mutating `next` so in-place transitions stay rollback-free on refusal.
pub(super) fn request(
    next: &mut SessionState,
    fx: &mut Effects,
    seat: SeatId,
    lease: Lease,
    key: ContentRef,
    fresh: &Fresh,
) -> Result<(), Refusal> {
    let replacing = usize::from(next.tickets.by_seat.contains_key(&(seat, key.viewer)))
        + usize::from(next.grants.by_seat.contains_key(&(seat, key.viewer)));
    let over_cap = |state: &SessionState, rep: usize| {
        state.streams_of(seat).saturating_sub(rep) >= MAX_STREAMS_PER_SEAT
            || (state.grants.len() + state.tickets.len()).saturating_sub(rep)
                >= MAX_STREAMS_PER_SESSION
    };
    if over_cap(next, replacing) {
        // Only pay the expiry scan when a cap is actually close to tripping.
        Arc::make_mut(&mut next.tickets).prune_expired(fresh.now);
        let replacing = usize::from(next.tickets.by_seat.contains_key(&(seat, key.viewer)))
            + usize::from(next.grants.by_seat.contains_key(&(seat, key.viewer)));
        if over_cap(next, replacing) {
            return Err(Refusal::TooManyStreams);
        }
    }
    end(next, fx, seat, key.viewer);
    let sharing = next.seats.get(&seat).and_then(|seat| seat.kind.sharing());
    Arc::make_mut(&mut next.tickets).insert(PendingTicket {
        secret: fresh.secret.clone(),
        seat,
        lease,
        sharing,
        key,
        expires: fresh.now + TICKET_TTL,
    });
    Ok(())
}

fn end(next: &mut SessionState, fx: &mut Effects, seat: SeatId, viewer: ViewerId) {
    if next.tickets.by_seat.contains_key(&(seat, viewer)) {
        Arc::make_mut(&mut next.tickets).remove_for(seat, viewer);
    }
    if next.grants.by_seat.contains_key(&(seat, viewer))
        && let Some(id) = Arc::make_mut(&mut next.grants).remove_for(seat, viewer)
    {
        fx.revoke.push(id);
    }
}

/// Releases only this seat's tickets and grants, rejecting a list larger than its pane allowance.
pub(super) fn release(
    next: &mut SessionState,
    fx: &mut Effects,
    seat: SeatId,
    viewers: &[ViewerId],
) -> Result<(), Refusal> {
    if viewers.len() > MAX_STREAMS_PER_SEAT {
        return Err(Refusal::Invalid);
    }
    for viewer in viewers {
        end(next, fx, seat, *viewer);
    }
    Ok(())
}

/// Spends `ticket` into a grant, if it is still valid for the seat and stream it was issued for.
/// All fallible checks run before mutating `next` so in-place transitions stay rollback-free on refusal.
pub(super) fn redeem(
    next: &mut SessionState,
    fx: &mut Effects,
    ticket: &Ticket,
    now: Instant,
) -> Result<(), Refusal> {
    let pending = next
        .tickets
        .by_secret
        .get(&ticket.0)
        .ok_or(Refusal::BadTicket)?;
    let current = next
        .seats
        .get(&pending.seat)
        .and_then(|seat| seat.kind.sharing());
    if now >= pending.expires || current != pending.sharing {
        return Err(Refusal::BadTicket);
    }
    let authority = authorize_stream(next, pending.seat, pending.lease, &pending.key)?;
    let (item, content, entry) =
        open_stream(&next.doc, &pending.key).ok_or(Refusal::ContentUnavailable)?;
    let matching = next
        .doc
        .workspace
        .workspace
        .items
        .iter()
        .find(|known| known.id == item)
        .map(|known| known.recipe.lane_matching.clone())
        .unwrap_or_default();
    let (content, entry) = (
        Box::new(content.clone()),
        entry.map(|entry| Box::new(entry.clone())),
    );
    let seat = pending.seat;
    let owner = next
        .seats
        .get(&seat)
        .is_some_and(|seat| matches!(seat.kind, SeatKind::Owner));
    // All checks passed; everything below is infallible.
    let pending = Arc::make_mut(&mut next.tickets)
        .remove(&ticket.0)
        .ok_or(Refusal::BadTicket)?;
    next.next_grant += 1;
    let grant = GrantId(next.next_grant);
    Arc::make_mut(&mut next.grants).insert(
        grant,
        Grant {
            seat: pending.seat,
            lease: pending.lease,
            sharing: pending.sharing,
            key: pending.key,
            authority,
        },
    );
    fx.outcome = Outcome::Opened {
        grant,
        authority,
        content,
        entry,
        matching,
        owner,
    };
    Ok(())
}

/// The authority `grant` has now, or `None` when it no longer passes: its seat is gone or on another lease or
/// sharing, or [`authorize`] refuses its stream.
fn authority_now(state: &SessionState, grant: &Grant) -> Option<Authority> {
    let seat = state.seats.get(&grant.seat)?;
    if seat.lease != grant.lease || seat.kind.sharing() != grant.sharing {
        return None;
    }
    authorize_stream(state, grant.seat, grant.lease, &grant.key).ok()
}

/// Re-authorizes every ticket and grant after a transition. A failing ticket disappears; a failing grant is removed
/// for good and reported in `fx.revoke`; a grant whose demand changed is reported in `fx.retarget`.
pub(super) fn sweep(next: &mut SessionState, fx: &mut Effects) {
    let invalid_tickets: Vec<Secret> = next
        .tickets
        .by_secret
        .values()
        .filter(|ticket| {
            let seat = next.seats.get(&ticket.seat);
            !(seat.is_some_and(|seat| seat.kind.sharing() == ticket.sharing)
                && authorize(next, ticket.seat, ticket.lease, Use::Stream(&ticket.key)).is_ok())
        })
        .map(|ticket| ticket.secret.clone())
        .collect();
    if !invalid_tickets.is_empty() {
        let tickets = Arc::make_mut(&mut next.tickets);
        for secret in invalid_tickets {
            tickets.remove(&secret);
        }
    }

    let mut moved = Vec::new();
    for (id, grant) in &next.grants.by_id {
        match authority_now(next, grant) {
            None => fx.revoke.push(*id),
            Some(now) if now != grant.authority => moved.push((*id, now)),
            Some(_) => {}
        }
    }
    if !fx.revoke.is_empty() || !moved.is_empty() {
        let grants = Arc::make_mut(&mut next.grants);
        for id in &fx.revoke {
            grants.remove(*id);
        }
        for (id, now) in moved {
            if let Some(grant) = grants.by_id.get_mut(&id) {
                grant.authority = now;
                fx.retarget.push((id, now));
            }
        }
    }
}
