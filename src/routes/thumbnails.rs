//! The thumbnail of an entry: its first picture as a JPEG, for the hover cards of the sidebar; of a live stream, its
//! picture as [`glance`](super::glance) decides it.

use super::glance::jpeg;
use crate::{AppState, Failure, access::Caller, thumbnails::Answer, video_sources::input_of};
use api_types::Audience;
use axum::{
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use foundation::{ErrorCode, UserError};
use serde::Deserialize;
use sessions::SessionId;
use workspace::store::Resolution;
use workspace::{Content, ContentId};

/// The entry to show and the session whose workspace holds it.
#[derive(Deserialize)]
pub(super) struct Params {
    session: String,
    entry: ContentId,
}

fn not_found(audience: Audience) -> Failure {
    super::refuse(
        audience,
        StatusCode::NOT_FOUND,
        &UserError::new(ErrorCode::ContentNotFound, "No such entry"),
    )
}

/// Answers with the first picture of the entry, tagged so that a client that holds it is told it is current. A
/// request the client aborts stops the decode when no other request waits for it. A Guest asks only of open items in
/// its own session.
pub(super) async fn get(
    caller: Caller,
    State(state): State<AppState>,
    Query(params): Query<Params>,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let audience = super::audience_of(caller);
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
    // A live stream has no entry; its row is asked for by the item's own content id and shows the stream's picture.
    let live = workspace
        .resolutions
        .iter()
        .filter(|(item, _)| !guest || workspace.open.contains(*item))
        .find_map(|(item, resolution)| match resolution {
            Resolution::Resolved { content, .. } if ContentId::of_item(item) == params.entry => {
                match content {
                    Content::LiveVideo(live) => Some((workspace.open.contains(item), live)),
                    Content::SeekableVideo(_) | Content::Playlist(_) => None,
                }
            }
            _ => None,
        });
    if let Some((open, live)) = live {
        return Ok(jpeg(
            state.glances.stream_picture(&state.live, live, open).await,
        ));
    }
    let video = workspace
        .resolutions
        .iter()
        .filter(|(item, _)| !guest || workspace.open.contains(*item))
        .find_map(|(_, resolution)| match resolution {
            Resolution::Resolved { content, .. } => content.entry(&params.entry),
            _ => None,
        })
        .map(|entry| input_of(&entry.video))
        .ok_or_else(|| not_found(audience))?;
    let known = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim_start_matches("W/").trim_matches('"').to_owned());
    let answer = state.thumbnails.answer(video, known).await;
    match answer {
        Ok(Answer::Unchanged) => Ok(StatusCode::NOT_MODIFIED.into_response()),
        Ok(Answer::Picture { tag, jpeg }) => {
            // A tag is hexadecimal and a dash, which a header value always holds.
            let etag = HeaderValue::from_str(&format!("\"{tag}\"")).map_err(|error| {
                super::refuse(
                    audience,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &UserError::new(ErrorCode::Internal, error.to_string()),
                )
            })?;
            Ok((
                [
                    (header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg")),
                    (header::ETAG, etag),
                    (
                        header::CACHE_CONTROL,
                        HeaderValue::from_static("private, no-cache"),
                    ),
                ],
                jpeg,
            )
                .into_response())
        }
        Err(error) => Err(super::refuse(
            audience,
            StatusCode::UNPROCESSABLE_ENTITY,
            &error,
        )),
    }
}
