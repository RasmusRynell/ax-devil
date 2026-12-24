//! The route table against the real listeners: every row is called with every method as every kind of caller, and the
//! status must be the one the table promises.

use super::{Listener, ROUTES};
use crate::{
    AppState,
    access::{Policy, Principal},
    app,
    plugins::Plugins,
};
use axum::{
    Router,
    body::Body,
    extract::ConnectInfo,
    http::{Method, Request, StatusCode},
    routing::MethodFilter,
};
use handlers::Handlers;
use sessions::Secret;
use std::{net::SocketAddr, sync::Arc};
use tower::ServiceExt;

const PASSWORD: &str = "secret";

/// A kind of caller and the listener it reaches.
struct Caller {
    name: &'static str,
    listener: Listener,
    /// What the listener makes of the caller.
    principal: Principal,
    headers: &'static [(&'static str, &'static str)],
}

/// The three kinds of caller: the person at this machine, a holder of the server password, and a caller with no
/// credential on a shared listener.
fn callers() -> [Caller; 3] {
    [
        Caller {
            name: "local",
            listener: Listener::Local,
            principal: Principal::Owner,
            headers: &[("host", "127.0.0.1"), ("authorization", "Bearer secret")],
        },
        Caller {
            name: "password",
            listener: Listener::Server,
            principal: Principal::Owner,
            headers: &[("authorization", "Bearer secret")],
        },
        Caller {
            name: "nobody",
            listener: Listener::Server,
            principal: Principal::None,
            headers: &[("authorization", "Bearer guess")],
        },
    ]
}

fn router(listener: Listener) -> (Router, tempfile::TempDir, tokio::sync::watch::Sender<bool>) {
    let folder = tempfile::tempdir().unwrap();
    let settings = Arc::new(settings::Settings::load(&folder.path().join("default.json")).unwrap());
    let cache = folder.path().join("cache");
    let videos = crate::video_cache::start(&settings, &cache);
    let (stop, stopping) = tokio::sync::watch::channel(false);
    let policy = match listener {
        Listener::Local => Policy::Local(Secret::chosen(PASSWORD.into()).unwrap()),
        Listener::Server => Policy::shared(Some(Secret::chosen(PASSWORD.into()).unwrap())),
    };
    let state = AppState::new(
        settings,
        policy,
        videos,
        stopping,
        Plugins::fixed(Handlers::built_in()),
        &cache,
    )
    .with_network(crate::test_support::idle_network());
    (app(state), folder, stop)
}

async fn status(router: &Router, method: &Method, path: &str, caller: &Caller) -> StatusCode {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    for (name, value) in caller.headers {
        request = request.header(*name, *value);
    }
    let mut request = request.body(Body::from("{}")).unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([10, 0, 0, 9], 4000))));
    router.clone().oneshot(request).await.unwrap().status()
}

/// The rows a plugin frontend may call or load are in the route table and gated for callers without the password.
#[tokio::test]
async fn the_plugin_routes_are_rows_and_tasks_require_the_password() {
    let plugin_routes = [
        "/api/tasks/{id}/run",
        "/api/lanes/scenes",
        "/plugins/{token}/{*path}",
    ];
    for path in plugin_routes {
        assert!(ROUTES.iter().any(|route| route.path == path), "{path}");
    }
    // Without the password a task does not run.
    let nobody = &callers()[2];
    let (router, _folder, _stop) = router(nobody.listener);
    let got = status(&router, &Method::POST, "/api/tasks/any/run", nobody).await;
    assert_eq!(got, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn every_route_answers_every_caller_as_the_table_says() {
    let mut paths: Vec<_> = ROUTES.iter().map(|route| route.path).collect();
    paths.dedup();
    for caller in callers() {
        let (router, _folder, _stop) = router(caller.listener);
        for path in &paths {
            for method in [
                Method::GET,
                Method::POST,
                Method::PUT,
                Method::PATCH,
                Method::DELETE,
            ] {
                let got = status(&router, &method, path, &caller).await;
                let at = format!("{method} {path} as {}", caller.name);
                let served: Vec<_> = ROUTES
                    .iter()
                    .filter(|route| {
                        route.path == *path && route.listeners.contains(&caller.listener)
                    })
                    .collect();
                let row = served.iter().find(|route| {
                    MethodFilter::try_from(method.clone()).ok() == Some(route.method)
                });
                if served.is_empty() {
                    // The listener has no such route; release builds answer from the assets, which take GET only.
                    let unmounted = if cfg!(feature = "embed-assets") && method != Method::GET {
                        StatusCode::METHOD_NOT_ALLOWED
                    } else {
                        StatusCode::NOT_FOUND
                    };
                    assert_eq!(got, unmounted, "{at}");
                } else if let Some(row) = row {
                    if let Some(refused) = row.who.refusal(caller.principal) {
                        assert_eq!(got, refused, "{at}");
                    } else {
                        // Past the gate. What the handler makes of an empty request is its own business, and a path
                        // that names a thing (`{item}`) may say there is no such thing.
                        let refused = [
                            StatusCode::UNAUTHORIZED,
                            StatusCode::FORBIDDEN,
                            StatusCode::METHOD_NOT_ALLOWED,
                        ];
                        let missing = got == StatusCode::NOT_FOUND && !path.contains('{');
                        assert!(!refused.contains(&got) && !missing, "{at}: {got}");
                    }
                } else {
                    assert_eq!(got, StatusCode::METHOD_NOT_ALLOWED, "{at}");
                }
            }
        }
    }
}
