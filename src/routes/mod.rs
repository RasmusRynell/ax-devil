//! The backend's HTTP and WebSocket routes, one module per owning concept; each is a thin adapter over a service.
//!
//! [`ROUTES`] is the only place a route is mounted: its method, its path, the listeners that serve it and who may
//! call it. A listener mounts the rows that name it; everything else is not found there, and a method no row lists
//! for a path is answered with 405 whoever asks. `scripts/check-architecture.cjs` rejects `.route(` anywhere else.
//! What an Owner without Full access still may not see is decided by the handler from its [`Principal`](crate::access).

mod cache;
pub(crate) mod catalogs;
mod client_errors;
mod entity_snapshot;
mod folder;
mod glance;
mod handlers;
mod intake;
mod lane_scenes;
mod launch;
mod live;
mod network;
pub mod playback;
mod plugin_grants;
mod plugins;
pub(crate) mod resolve;
mod scan;
mod tasks;
mod thumbnails;
mod views;
mod workspaces;

#[cfg(test)]
mod conformance;

use crate::{
    AppState, Failure,
    access::{self, Principal, Who},
    rejected,
};
use api_types::{
    Audience,
    endpoints::{self as api, Endpoint, Method},
    project,
};
use axum::{
    Json, Router,
    body::Body,
    extract::Request,
    http::{StatusCode, header},
    middleware::{Next, from_fn, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{MethodFilter, MethodRouter, on},
};
use foundation::{CancelToken, ErrorCode, ItemId, UserError};
use futures_util::StreamExt;
use workspace::Entry;

/// Cancels the blocking work of a request or socket when its future is dropped, as the server does when the client
/// goes away.
pub(crate) struct CancelOnDrop(pub(crate) CancelToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Runs `work` on a blocking thread with a [`CancelToken`] that is cancelled when the returned future is dropped, as
/// the server does when the client closes the request.
pub(super) async fn spawn_cancellable<T>(
    work: impl FnOnce(CancelToken) -> T + Send + 'static,
) -> Result<T, tokio::task::JoinError>
where
    T: Send + 'static,
{
    let cancel = CancelToken::new();
    let _cancel_when_dropped = CancelOnDrop(cancel.clone());
    tokio::task::spawn_blocking(move || work(cancel)).await
}

/// A refused request: the status and `error` as `audience` may read it.
pub(super) fn refuse(audience: Audience, status: StatusCode, error: &UserError) -> Failure {
    (status, Json(project(error, audience)))
}

/// What an Owner may read of a failure: host paths and reasons are always shown to an Owner.
pub(super) fn audience(principal: Principal) -> Audience {
    Audience {
        host_details: principal.is_owner(),
    }
}

/// The 404 for something a request names that the workspace does not have.
pub(super) fn not_found(what: &str) -> (StatusCode, UserError) {
    (
        StatusCode::NOT_FOUND,
        UserError::new(ErrorCode::ContentNotFound, format!("No such {what}")),
    )
}

/// The entry `entry` of the item `item`, in whichever session holds the item.
pub(super) fn find_entry(
    state: &AppState,
    item: &str,
    entry: &str,
) -> Result<Entry, (StatusCode, UserError)> {
    let held = ItemId::parse(item)
        .and_then(|id| state.sessions.find_item(id))
        .ok_or_else(|| not_found("item"))?;
    let content = held.content.ok_or_else(|| not_found("item"))?;
    content
        .entries()
        .iter()
        .find(|candidate| candidate.id.as_str() == entry)
        .cloned()
        .ok_or_else(|| not_found("entry"))
}

/// The listeners of one backend.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Listener {
    /// Loopback, for the person at this machine.
    Local,
    /// A network listener (the desktop's sharing listener or `ax-devil serve`), where the server password is the only
    /// Owner credential.
    Server,
}

type Handler = fn(MethodFilter) -> MethodRouter<AppState>;

/// One row of the table: a method on a path.
pub(crate) struct Route {
    pub method: MethodFilter,
    pub path: &'static str,
    pub listeners: &'static [Listener],
    pub who: Who,
    handler: Handler,
}

const fn json<E: Endpoint>(who: Who, handler: Handler) -> Route {
    let method = match E::METHOD {
        Method::Get => MethodFilter::GET,
        Method::Post => MethodFilter::POST,
        Method::Patch => MethodFilter::PATCH,
    };
    raw(method, E::PATH, EVERY, who, handler)
}

const fn raw(
    method: MethodFilter,
    path: &'static str,
    listeners: &'static [Listener],
    who: Who,
    handler: Handler,
) -> Route {
    Route {
        method,
        path,
        listeners,
        who,
        handler,
    }
}

const EVERY: &[Listener] = &[Listener::Local, Listener::Server];
/// The desktop's own commands act on this machine, so no other listener serves them.
const LOCAL: &[Listener] = &[Listener::Local];

/// Every route the backend mounts.
pub(crate) const ROUTES: &[Route] = &[
    json::<api::Info>(Who::Public, |m| on(m, crate::info)),
    json::<api::ClientErrors>(Who::Public, |m| {
        on(m, client_errors::post).layer(client_errors::limit())
    }),
    json::<api::GetSettings>(Who::Owner, |m| on(m, crate::get_settings)),
    json::<api::PatchSettings>(Who::Owner, |m| on(m, crate::patch_settings)),
    raw(MethodFilter::POST, "/api/launch", LOCAL, Who::Owner, |m| {
        on(m, launch::post)
    }),
    json::<api::GetHandlers>(Who::Owner, |m| on(m, handlers::get_handlers)),
    json::<api::GetPlugins>(Who::Owner, |m| on(m, handlers::get_plugins)),
    json::<api::InstallPlugin>(Who::Owner, |m| on(m, plugins::install)),
    json::<api::RemovePlugin>(Who::Owner, |m| on(m, plugins::remove)),
    json::<api::UpdatePlugin>(Who::Owner, |m| on(m, plugins::update)),
    json::<api::PluginSettings>(Who::Owner, |m| on(m, plugins::settings)),
    json::<api::CreatePluginGrant>(Who::Owner, |m| on(m, plugin_grants::create)),
    json::<api::ListPluginGrants>(Who::PluginViewRead, |m| on(m, plugin_grants::recent)),
    json::<api::ListPluginGrant>(Who::PluginViewRead, |m| on(m, plugin_grants::list)),
    raw(
        MethodFilter::GET,
        "/api/plugins/grants/read",
        EVERY,
        Who::PluginViewRead,
        |m| on(m, plugin_grants::read),
    ),
    json::<api::CopyCatalog>(Who::Owner, |m| on(m, catalogs::copy)),
    json::<api::ReloadCatalog>(Who::Owner, |m| on(m, catalogs::reload)),
    json::<api::DeleteCatalog>(Who::Owner, |m| on(m, catalogs::delete)),
    json::<api::ClearCache>(Who::Owner, |m| on(m, cache::clear)),
    json::<api::ScanResolver>(Who::Owner, |m| on(m, scan::scan)),
    raw(
        MethodFilter::POST,
        "/api/live/events",
        EVERY,
        Who::Owner,
        |m| on(m, live::events),
    ),
    json::<api::AdjustLens>(Who::Owner, |m| on(m, live::adjust)),
    json::<api::ReadOptics>(Who::Owner, |m| on(m, live::optics)),
    json::<api::ListResolutions>(Who::Owner, |m| on(m, live::resolutions)),
    json::<api::ListSources>(Who::Owner, |m| on(m, live::sources)),
    raw(
        MethodFilter::GET,
        "/api/live/snapshot/{item}",
        EVERY,
        Who::PluginViewRead,
        |m| on(m, glance::snapshot),
    ),
    raw(
        MethodFilter::GET,
        "/api/live/snapshot/network/{address}",
        EVERY,
        Who::Owner,
        |m| on(m, glance::found_snapshot),
    ),
    json::<api::CheckLive>(Who::Owner, |m| on(m, glance::check)),
    json::<api::ExpandLive>(Who::Owner, |m| on(m, glance::expansions)),
    json::<api::CheckFiles>(Who::Owner, |m| on(m, intake::check)),
    json::<api::ListFolder>(Who::Owner, |m| on(m, folder::list)),
    json::<api::FileExists>(Who::Owner, |m| on(m, folder::exists)),
    raw(MethodFilter::GET, "/api/network", EVERY, Who::Owner, |m| {
        on(m, network::snapshots)
    }),
    json::<api::ScanNetwork>(Who::Owner, |m| on(m, network::scan)),
    json::<api::CancelNetwork>(Who::Owner, |m| on(m, network::cancel)),
    json::<api::ResolveResolver>(Who::Owner, |m| on(m, resolve::resolve)),
    json::<api::RecentWorkspaces>(Who::Owner, |m| on(m, workspaces::recent)),
    json::<api::ListFavorites>(Who::Owner, |m| on(m, workspaces::favorites)),
    json::<api::ChangeFavorites>(Who::Owner, |m| on(m, workspaces::change_favorites)),
    raw(
        MethodFilter::GET,
        "/api/thumbnail",
        EVERY,
        Who::PluginViewRead,
        |m| on(m, thumbnails::get),
    ),
    raw(
        MethodFilter::GET,
        "/api/entity-snapshot",
        EVERY,
        Who::PluginViewRead,
        |m| on(m, entity_snapshot::get),
    ),
    raw(
        MethodFilter::POST,
        "/api/tasks/{id}/run",
        EVERY,
        Who::Owner,
        |m| on(m, tasks::run).layer(tasks::limit()),
    ),
    raw(
        MethodFilter::GET,
        "/api/lanes/scenes",
        EVERY,
        Who::Owner,
        |m| on(m, lane_scenes::get),
    ),
    raw(
        MethodFilter::GET,
        "/plugins/{token}/{*path}",
        EVERY,
        Who::Public,
        |m| on(m, views::get),
    ),
    json::<api::ListSessions>(Who::Owner, |m| on(m, crate::session::list)),
    json::<api::GetRemoteAccess>(Who::Owner, |m| on(m, crate::share::get_remote_access)),
    json::<api::SetRemoteAccess>(Who::Owner, |m| on(m, crate::share::set_remote_access)),
    raw(
        MethodFilter::GET,
        "/api/session",
        EVERY,
        Who::Upgrade,
        |m| on(m, crate::session::socket),
    ),
    raw(
        MethodFilter::GET,
        "/api/playback",
        EVERY,
        Who::Upgrade,
        |m| on(m, playback::upgrade),
    ),
];

/// The sockets' paths: their failures are upgrade refusals no page reads as JSON.
const SOCKETS: [&str; 2] = ["/api/session", "/api/playback"];

/// Answers an extractor's plain-text rejection (a body that is not the route's JSON, a missing content type, a bad path
/// or query) as an `ErrorWire` under the same status, so a JSON route fails in one shape. The text is axum's own and
/// names only what the caller sent. Left as they are: responses that are not plain text (images, the scan stream,
/// bodiless 404 and 405), the sockets' upgrade refusals and any 429, which a handler words itself.
async fn wire_rejections(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    let response = next.run(request).await;
    let status = response.status();
    let plain = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|kind| kind.to_str().ok())
        .is_some_and(|kind| kind.starts_with("text/plain"));
    let rejection = (status.is_client_error() || status.is_server_error())
        && status != StatusCode::TOO_MANY_REQUESTS;
    if !plain || !rejection || !path.starts_with("/api/") || SOCKETS.contains(&path.as_str()) {
        return response;
    }
    let text = head_of(response.into_body()).await;
    let reason = if text.is_empty() {
        "the request was not accepted".to_owned()
    } else {
        text
    };
    rejected(status, reason).into_response()
}

/// How many bytes of a rejection's text an `ErrorWire` carries: serde's message can quote a whole value the caller sent.
const REASON_MOST: usize = 1024;

/// The start of `body` as text, at most [`REASON_MOST`] bytes of it, with an ellipsis when more followed. Only the
/// bytes kept are copied and nothing is read once the budget is spent and one more byte has shown there is more; a
/// character cut in two is left out whole.
async fn head_of(body: Body) -> String {
    let mut stream = body.into_data_stream();
    let mut read = Vec::new();
    let mut cut = false;
    while let Some(Ok(chunk)) = stream.next().await {
        let room = REASON_MOST - read.len();
        read.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if chunk.len() > room {
            cut = true;
            break;
        }
    }
    let mut text = match std::str::from_utf8(&read) {
        Ok(text) => text.to_owned(),
        Err(error) if cut && error.error_len().is_none() => {
            String::from_utf8_lossy(&read[..error.valid_up_to()]).into_owned()
        }
        Err(_) => String::from_utf8_lossy(&read).into_owned(),
    };
    if cut {
        text.push('\u{2026}');
    }
    text
}

/// The routes `listener` serves, and in release builds the embedded frontend for every other GET.
pub(crate) fn mount(listener: Listener, state: AppState) -> Router {
    let mut router = Router::new();
    for route in ROUTES
        .iter()
        .filter(|route| route.listeners.contains(&listener))
    {
        // On the method router, so a method no row lists is 405 before anyone's credentials are looked at.
        let gate = from_fn_with_state((state.clone(), route.who), access::require);
        router = router.route(route.path, (route.handler)(route.method).route_layer(gate));
    }
    #[cfg(feature = "embed-assets")]
    {
        router = router.fallback_service(axum::routing::get(crate::asset));
    }
    router.with_state(state).layer(from_fn(wire_rejections))
}

#[cfg(test)]
mod tests {
    use super::{Body, REASON_MOST, head_of};
    use futures_util::stream;
    use std::convert::Infallible;

    async fn head(chunks: &[&[u8]]) -> String {
        let chunks: Vec<Result<Vec<u8>, Infallible>> =
            chunks.iter().map(|chunk| Ok(chunk.to_vec())).collect();
        head_of(Body::from_stream(stream::iter(chunks))).await
    }

    #[tokio::test]
    async fn a_rejection_keeps_its_first_bytes_and_an_ellipsis_only_when_more_followed() {
        let full = "a".repeat(REASON_MOST);
        let (head_part, rest) = full.as_bytes().split_at(1000);
        // Exactly the budget, in one chunk or several, even with an empty one after: nothing was lost.
        assert_eq!(head(&[full.as_bytes()]).await, full);
        assert_eq!(head(&[head_part, rest, b""]).await, full);
        // One byte more, wherever the chunk boundary falls, or a far longer one: cut, and no more is kept.
        let cut = format!("{full}\u{2026}");
        assert_eq!(head(&[full.as_bytes(), b"b"]).await, cut);
        assert_eq!(
            head(&[head_part, b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]).await,
            cut
        );
        assert_eq!(head(&["a".repeat(5000).as_bytes()]).await, cut);
        // A character straddling the cutoff is dropped whole, not left as a replacement.
        let straddling = format!("{}\u{e9}", "a".repeat(REASON_MOST - 1));
        assert_eq!(
            head(&[straddling.as_bytes()]).await,
            format!("{}\u{2026}", "a".repeat(REASON_MOST - 1))
        );
        // Nothing to read is nothing.
        assert_eq!(head(&[]).await, "");
    }
}
