//! Applying a seat's incoming [`View`] snapshot and clamping presenter clock intents.

use super::{Effects, Outcome};
use crate::session::{
    Lease, Refusal, SeatId, SessionState, Use,
    authorize::{Standing, authorize, standing},
    commands::Scope,
    layout::Layout,
    views::{View, restrict},
};
use std::sync::Arc;

/// The server's furthest-back time a presenter's clock intent may claim, in microseconds before it is received.
const INTENT_MAX_AGE_US: i64 = 2_000_000;

/// True if the presenter's stream-relevant fields (`item`, `entry`, `clock` of each viewer) changed.
pub(super) fn presenter_streams_changed(before: &View, after: &View) -> bool {
    if before.viewers.len() != after.viewers.len() {
        return true;
    }
    before.viewers.iter().any(|(id, prev)| {
        after.viewers.get(id).is_none_or(|now| {
            now.item != prev.item || now.entry != prev.entry || now.clock != prev.clock
        })
    })
}

/// Settles `seq` and applies the view if the seat may set one, else reports the refusal in the outcome. Only a seat
/// that is gone is refused outright: it has no sequence number to settle.
pub(super) fn set_view(
    next: &mut SessionState,
    fx: &mut Effects,
    seat: SeatId,
    lease: Lease,
    view: View,
    seq: u64,
    now_us: i64,
) -> Result<(), Refusal> {
    let standing = standing(next, seat, lease)?;
    let allowed = authorize(next, seat, lease, Use::Command(Scope::View)).and_then(|()| {
        // A layout beyond the pane limit, or one that is not a tree of distinct viewers, is not shown by anyone.
        if view.layout.as_ref().is_none_or(Layout::is_valid) {
            Ok(())
        } else {
            Err(Refusal::Invalid)
        }
    });
    let current = Arc::make_mut(&mut next.seats)
        .get_mut(&seat)
        .ok_or(Refusal::SeatGone)?;
    if seq <= current.views_done {
        // Overwritten by a later view already finished.
        return Ok(());
    }
    current.views_done = seq;
    if let Err(refusal) = allowed {
        fx.outcome = Outcome::ViewRefused(refusal);
        return Ok(());
    }
    match standing {
        Standing::Owner => {
            // Owner views are whole snapshots: concurrent updates can undo another Owner's pane change.
            // Distinguishing a close from a stale omission needs a base revision or explicit pane operations;
            // an incoming view therefore never closes an item just because it omits its pane.
            let view = keep_overlays(
                keep_viewports(
                    clamp_intents(view, &next.presenter, now_us),
                    &next.presenter,
                ),
                &next.presenter,
            );
            let published = restrict(&view, &next.doc);
            if published != *next.presenter {
                next.presenter = Arc::new(published);
                next.presenter_rev += 1;
                next.presenter_by = Some(seat);
            }
        }
        Standing::Following | Standing::Exploring => {
            let stored = next.seats.get(&seat).and_then(|seat| seat.view.as_ref());
            let kept = stored.unwrap_or(&next.presenter);
            let own = Arc::new(restrict(
                &keep_overlays(keep_viewports(view, kept), kept),
                &next.doc,
            ));
            if let Some(seat) = Arc::make_mut(&mut next.seats).get_mut(&seat) {
                seat.view = Some(own);
            }
        }
        // Refused above.
        Standing::Watching => {}
    }
    Ok(())
}

/// The presenter's clock intents are stamped in server time, so none may claim to be from the future or from long
/// ago. An intent the presenter already had is kept as it was stored: the window re-sends the current intent with
/// every other view change, and only a changed one carries a new stamp.
fn clamp_intents(mut view: View, published: &View, now_us: i64) -> View {
    for (id, viewer) in &mut view.viewers {
        let stored = published.viewers.get(id).and_then(|viewer| viewer.clock);
        if let Some(clock) = &mut viewer.clock
            && stored != Some(*clock)
        {
            clock.at_us = clock
                .at_us
                .clamp(now_us.saturating_sub(INTENT_MAX_AGE_US), now_us);
        }
    }
    view
}

/// Every viewer of `view` shows the viewport `stored` has for the same item: a viewport changes only through its own
/// command, and a view sent whole is built from a copy that may be older than another seat's zoom.
fn keep_viewports(mut view: View, stored: &View) -> View {
    for (id, viewer) in &mut view.viewers {
        viewer.viewport = stored
            .viewers
            .get(id)
            .filter(|kept| kept.item == viewer.item)
            .and_then(|kept| kept.viewport);
    }
    view
}

/// `view` with the overlays `stored` has: they change only through their own command.
fn keep_overlays(mut view: View, stored: &View) -> View {
    view.overlays = stored.overlays;
    view
}
