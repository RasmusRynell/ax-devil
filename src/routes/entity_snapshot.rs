//! On-demand entity snapshot retrieval: returns the newest stored picture for one tracked entity on either an open
//! live stream or a resolved recording/playlist entry.
//!
//! Admits Owner and seated Guests with plugin views enabled (`Who::PluginViewRead`), scoped to the requested session
//! and, for Guests, only to open items. Never returns host paths or credentials.

use super::CancelOnDrop;
use crate::{AppState, Failure, access::Caller};
use api_types::Audience;
use axum::{
    extract::{Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use foundation::{CancelToken, ErrorCode, UserError};
use scene::Image;
use scene_store::{Admission, Ingest};
use serde::Deserialize;
use sessions::SessionId;
use workspace::{Content, ContentId, store::Resolution};

/// Query parameters for `GET /api/entity-snapshot`.
#[derive(Deserialize)]
pub(super) struct Params {
    session: String,
    entry: ContentId,
    entity: String,
    /// Optional lane slot for offline entries; when omitted, every lane of the entry is checked.
    slot: Option<String>,
}

fn not_found(audience: Audience) -> Failure {
    super::refuse(
        audience,
        StatusCode::NOT_FOUND,
        &UserError::new(ErrorCode::ContentNotFound, "No entity snapshot available"),
    )
}

/// Sniffs the image MIME type from magic bytes, defaulting to JPEG.
fn image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    }
}

fn image_response(image: Image) -> Response {
    let mime = image_mime(&image.data);
    let ts = HeaderValue::from_str(&image.timestamp.as_us().to_string())
        .unwrap_or_else(|_| HeaderValue::from_static("0"));
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(mime)),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::HeaderName::from_static("x-snapshot-timestamp-us"),
                ts,
            ),
        ],
        image.data,
    )
        .into_response()
}

/// Returns the newest picture for `entity` on `entry` in `session`, or 404 when none is available.
pub(super) async fn get(
    caller: Caller,
    State(state): State<AppState>,
    Query(params): Query<Params>,
) -> Result<Response, Failure> {
    let audience = super::audience_of(caller);
    if params.entity.trim().is_empty() {
        return Err(not_found(audience));
    }
    let guest = matches!(caller, Caller::Guest(_));
    let session = params
        .session
        .parse::<SessionId>()
        .ok()
        .filter(|id| match caller {
            Caller::Owner(_) => true,
            Caller::Guest(session) => *id == session,
        })
        .and_then(|id| state.sessions.subscribe(id))
        .map(|watcher| watcher.borrow().clone())
        .ok_or_else(|| not_found(audience))?;
    let workspace = &session.doc.workspace;

    // Live stream: check primary and secondary overlay tracks on the open feed.
    let live = workspace
        .resolutions
        .iter()
        .filter(|(item, _)| !guest || workspace.open.contains(*item))
        .find_map(|(item, resolution)| match resolution {
            Resolution::Resolved { content, .. } if ContentId::of_item(item) == params.entry => {
                match content {
                    Content::LiveVideo(live) => Some(live),
                    Content::SeekableVideo(_) | Content::Playlist(_) => None,
                }
            }
            _ => None,
        });
    if let Some(live) = live {
        return state
            .live
            .entity_snapshot(live, &params.entity)
            .map(image_response)
            .ok_or_else(|| not_found(audience));
    }

    // Offline recording / playlist entry: check requested slot or every overlay lane of the entry.
    let lanes: Vec<_> = workspace
        .resolutions
        .iter()
        .filter(|(item, _)| !guest || workspace.open.contains(*item))
        .find_map(|(_, resolution)| match resolution {
            Resolution::Resolved { content, .. } => content.entry(&params.entry),
            _ => None,
        })
        .map(|entry| {
            entry
                .overlays
                .iter()
                .filter(|lane| params.slot.as_deref().is_none_or(|slot| lane.slot == slot))
                .cloned()
                .collect()
        })
        .ok_or_else(|| not_found(audience))?;

    if lanes.is_empty() {
        return Err(not_found(audience));
    }
    let admission = if guest {
        Admission::Reuse
    } else {
        Admission::Compute
    };
    let cancel = CancelToken::new();
    let _cancel_when_dropped = CancelOnDrop(cancel.clone());
    let entity = params.entity;
    let (found, pending) = tokio::task::spawn_blocking(move || {
        let mut pending = false;
        let mut best: Option<Image> = None;
        for lane in &lanes {
            if cancel.is_cancelled() {
                break;
            }
            let Ok(track) = state.overlays.open_track(lane, admission, &cancel) else {
                continue;
            };
            if matches!(track.snapshot().ingest, Ingest::Reading) {
                pending = true;
                continue;
            }
            match track.entity_snapshot(&entity, &cancel) {
                Ok(Some(image))
                    if best
                        .as_ref()
                        .is_none_or(|cur| image.timestamp > cur.timestamp) =>
                {
                    best = Some(image);
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        (best, pending)
    })
    .await
    .unwrap_or((None, false));

    if let Some(image) = found {
        return Ok(image_response(image));
    }
    if pending {
        return Err(super::refuse(
            audience,
            StatusCode::SERVICE_UNAVAILABLE,
            &UserError::new(ErrorCode::NotBuilt, "Overlay is still loading"),
        ));
    }
    Err(not_found(audience))
}
