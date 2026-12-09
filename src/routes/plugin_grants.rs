//! Scoped file and folder grant routes for plugin views.
//!
//! Creating a grant requires the Owner role (`Who::Owner`): it is created only after the Owner picks a path through
//! the host UI (`usePickPath`). Listing and reading grants (`Who::PluginViewRead`) also admit a Guest whose session
//! allows plugin views, which never sees host details. List and read calls enforce both plugin ownership and canonical
//! containment beneath the granted root.

use crate::{
    AppState, Failure,
    access::{Caller, Principal},
    plugins::grants::GrantError,
};
use api_types::{
    Audience,
    handlers::{
        CreateGrantRequest, GrantInfo, GrantListing, ListGrantRequest, ListGrantsRequest,
        PluginGrants, PluginStatus,
    },
    project,
};
use axum::{
    Json,
    body::Body,
    extract::{Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use foundation::{ErrorCode, UserError};
use serde::Deserialize;
use serde_json::Value;
use sessions::SessionId;
use std::{collections::HashSet, path::PathBuf};

/// Query parameters for `GET /api/plugins/grants/read`.
#[derive(Deserialize)]
pub(super) struct ReadGrantQuery {
    plugin: String,
    grant: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    offset: Option<u64>,
    #[serde(default)]
    length: Option<u64>,
}

fn collect_strings(value: &Value, out: &mut HashSet<String>) {
    match value {
        Value::String(text) => {
            out.insert(text.clone());
        }
        Value::Array(items) => {
            for item in items {
                collect_strings(item, out);
            }
        }
        Value::Object(map) => {
            for item in map.values() {
                collect_strings(item, out);
            }
        }
        _ => {}
    }
}

/// The grant tokens a Guest of `session` may read for `plugin`: only when `plugin` exposes a view and only tokens
/// referenced in that session's workspace view state for `plugin`.
fn guest_allowed_grants(state: &AppState, session: SessionId, plugin: &str) -> HashSet<String> {
    let has_view = state.plugins.info().plugins.iter().any(|entry| {
        matches!(
            &entry.status,
            PluginStatus::Loaded { id, views, .. } if id == plugin && !views.is_empty()
        )
    });
    if !has_view {
        return HashSet::new();
    }
    let Some(watcher) = state.sessions.subscribe(session) else {
        return HashSet::new();
    };
    let mut allowed = HashSet::new();
    if let Some(view_state) = watcher
        .borrow()
        .doc
        .workspace
        .workspace
        .view_state
        .get(plugin)
    {
        for value in view_state.values() {
            collect_strings(value, &mut allowed);
        }
    }
    allowed
}

fn deny_missing(audience: Audience) -> Failure {
    fail(
        audience,
        GrantError::NotFound(UserError::new(
            ErrorCode::ContentNotFound,
            "Grant not found",
        )),
    )
}

fn fail(audience: Audience, error: GrantError) -> Failure {
    let (status, user_error) = match error {
        GrantError::NotFound(err) => (StatusCode::NOT_FOUND, err),
        GrantError::Invalid(err) => (StatusCode::BAD_REQUEST, err),
        GrantError::Forbidden(err) => (StatusCode::FORBIDDEN, err),
        GrantError::TooLarge(err) => (StatusCode::PAYLOAD_TOO_LARGE, err),
        GrantError::Internal(err) => (StatusCode::INTERNAL_SERVER_ERROR, err),
    };
    (status, Json(project(&user_error, audience)))
}

async fn run_blocking<T: Send + 'static>(
    audience: Audience,
    work: impl FnOnce() -> Result<T, GrantError> + Send + 'static,
) -> Result<T, Failure> {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|error| {
            tracing::error!("Plugin grant operation stopped unexpectedly: {error}");
            Err(GrantError::Internal(UserError::new(
                ErrorCode::Internal,
                "The file operation stopped unexpectedly",
            )))
        })
        .map_err(|error| fail(audience, error))
}

/// `POST /api/plugins/grants`: binds an Owner-chosen host path to an opaque grant token for `plugin`.
pub(super) async fn create(
    principal: Principal,
    State(state): State<AppState>,
    Json(request): Json<CreateGrantRequest>,
) -> Result<Json<GrantInfo>, Failure> {
    let audience = super::audience(principal);
    let path = PathBuf::from(request.path);
    let info = run_blocking(audience, move || {
        state
            .plugins
            .create_grant(&request.plugin, &path, request.kind)
    })
    .await?;
    Ok(Json(info))
}

/// `GET /api/plugins/grants/recent`: returns existing grants owned by `plugin`, most recently used first.
/// For a Guest, restricted to plugins that expose a view and grants referenced in that Guest's session view state.
pub(super) async fn recent(
    caller: Caller,
    State(state): State<AppState>,
    Query(query): Query<ListGrantsRequest>,
) -> Result<Json<PluginGrants>, Failure> {
    let audience = super::audience_of(caller);
    let allowed = match caller {
        Caller::Owner(_) => None,
        Caller::Guest(session) => Some(guest_allowed_grants(&state, session, &query.plugin)),
    };
    let grants = run_blocking(audience, move || {
        let mut grants = state.plugins.list_grants(&query.plugin);
        if let Some(allowed) = allowed {
            grants.retain(|grant| allowed.contains(&grant.grant));
        }
        Ok(grants)
    })
    .await?;
    Ok(Json(PluginGrants { grants }))
}

/// `GET /api/plugins/grants/list`: lists files and folders inside a granted folder.
pub(super) async fn list(
    caller: Caller,
    State(state): State<AppState>,
    Query(query): Query<ListGrantRequest>,
) -> Result<Json<GrantListing>, Failure> {
    let audience = super::audience_of(caller);
    if let Caller::Guest(session) = caller
        && !guest_allowed_grants(&state, session, &query.plugin).contains(&query.grant)
    {
        return Err(deny_missing(audience));
    }
    let listing = run_blocking(audience, move || {
        state.plugins.list_grant(
            &query.plugin,
            &query.grant,
            query.path.as_deref(),
            query.recursive.unwrap_or(false),
        )
    })
    .await?;
    Ok(Json(listing))
}

/// `GET /api/plugins/grants/read`: streams raw bytes (or a byte range) from a granted file.
pub(super) async fn read(
    caller: Caller,
    State(state): State<AppState>,
    Query(query): Query<ReadGrantQuery>,
) -> Result<Response, Failure> {
    let audience = super::audience_of(caller);
    if let Caller::Guest(session) = caller
        && !guest_allowed_grants(&state, session, &query.plugin).contains(&query.grant)
    {
        return Err(deny_missing(audience));
    }
    let read = run_blocking(audience, move || {
        state.plugins.read_grant(
            &query.plugin,
            &query.grant,
            query.path.as_deref(),
            query.offset,
            query.length,
        )
    })
    .await?;
    let mut response = (
        [(header::CONTENT_TYPE, read.content_type)],
        [(header::CACHE_CONTROL, "no-store")],
        Body::from(read.bytes),
    )
        .into_response();
    if let Ok(total) = HeaderValue::from_str(&read.total_size.to_string()) {
        response.headers_mut().insert("x-total-size", total);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use crate::{
        plugins::Plugins,
        test_support::{TestApp, json},
    };
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use handlers::Handlers;
    use serde_json::{Value, json};

    fn post(uri: &str, body: Value) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    #[tokio::test]
    async fn grants_create_list_read_and_revoke_on_plugin_remove() {
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("hello.bin"), [0u8, 1, 2, 3, 4]).unwrap();

        let test = TestApp::over(|folder| {
            Plugins::new(Ok(folder.join("plugins.json")), Handlers::built_in())
        });
        let plugin = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/plugins/derived-demo");
        let (status, _) = test
            .send(post("/api/plugins/install", json!({ "path": plugin })))
            .await;
        assert_eq!(status, StatusCode::OK);

        // Unknown plugin is refused.
        let (status, _) = test
            .send(post(
                "/api/plugins/grants",
                json!({ "plugin": "nope", "path": data.path(), "kind": "folder" }),
            ))
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Create grant for installed plugin.
        let (status, body) = test
            .send(post(
                "/api/plugins/grants",
                json!({ "plugin": "derived-demo", "path": data.path(), "kind": "folder" }),
            ))
            .await;
        assert_eq!(status, StatusCode::OK);
        let grant = json(&body)["grant"].as_str().unwrap().to_owned();

        // List grant contents.
        let list_uri = format!("/api/plugins/grants/list?plugin=derived-demo&grant={grant}");
        let (status, body) = test
            .send(
                Request::builder()
                    .uri(&list_uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(json(&body)["entries"][0]["path"], "hello.bin");

        // Read byte range with X-Total-Size header.
        let read_uri = format!(
            "/api/plugins/grants/read?plugin=derived-demo&grant={grant}&path=hello.bin&offset=1&length=3"
        );
        let response = test
            .open(
                Request::builder()
                    .uri(&read_uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["x-total-size"], "5");
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(&bytes[..], &[1u8, 2, 3]);

        // Removing the plugin revokes its grants.
        let (status, _) = test
            .send(post(
                "/api/plugins/remove",
                json!({ "target": "derived-demo" }),
            ))
            .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = test
            .send(
                Request::builder()
                    .uri(&list_uri)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}
