//! `GET /api/sessions`: the sessions of this backend the caller can attach to.

use crate::AppState;
use api_types::SessionSummary;
use axum::{Json, extract::State};

/// Lists the sessions for an Owner (the route table checks it).
pub(crate) async fn list(State(state): State<AppState>) -> Json<Vec<SessionSummary>> {
    Json(
        state
            .sessions
            .list()
            .into_iter()
            .map(|listing| SessionSummary {
                link: listing.link.and_then(|link| state.hosting.join_url(&link)),
                link_problem: state.hosting.link_problem(),
                id: listing.id.to_string(),
                owner_present: listing.owner_present,
                seat: listing.seat,
                participants: u32::try_from(listing.seats).unwrap_or(u32::MAX),
            })
            .collect(),
    )
}
