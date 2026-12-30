//! The routes behind the live form: the questions it asks a camera (stream sizes, analytics sources, DataHub topics).
//! The network scan's routes are in [`super::network`].
//!
//! A question connects to the camera with the form's connection, so its `$NAME` references expand as a stream item's
//! do for the person at this machine, and stay literal for anyone else. The question is the handler's future, so a client that drops the request ends the connection. A question about another stream of a camera (`like`) authenticates with
//! that stream's saved login on the backend, for the person at this machine only and under the rule of the intake's
//! `copy_login`. Nothing here logs or returns a login.

use crate::{AppState, Failure, session::live::defaults};
use api_types::{
    Audience, ErrorParams, ErrorWire,
    live::{
        LiveConnection, LiveItemRef, LiveOptics, LiveReason, LiveResolutions, ResolutionsRequest,
        SourcesAnswer, SourcesOverlay, SourcesRequest,
    },
    project,
};
use axum::{Json, extract::State, http::StatusCode};
use foundation::{CancelToken, ErrorCode, Interrupt, UserError};
use sessions::session::HeldItem;
use workspace::{Content, Environment, ResolvedCamera, Secret, Source, intake};

/// Resolves an Owner's reference only in the session that sent the camera question.
pub(super) fn saved_stream(state: &AppState, stream: &LiveItemRef) -> Option<HeldItem> {
    state
        .sessions
        .find_item_in(stream.session.parse().ok()?, stream.item)
}

/// A camera that did not answer, or answered no: its reason is a code the client words, never the device's text.
fn camera_failed(reason: LiveReason) -> Failure {
    let error = ErrorWire {
        code: ErrorCode::CameraFailed,
        params: ErrorParams {
            camera: Some(reason),
            ..ErrorParams::default()
        },
        reason: None,
        location: None,
    };
    (StatusCode::BAD_GATEWAY, Json(error))
}

/// The camera `connection` names, with the settings' defaults for what it leaves out and its references expanded.
/// A blank password is the configured one, and a blank login of a connection `like` a saved stream is that stream's,
/// when the camera is the same one.
fn camera(state: &AppState, connection: LiveConnection) -> Result<ResolvedCamera, Failure> {
    let settings = state.settings.state();
    let handlers = state.plugins.handlers();
    let mut defaults = defaults(&settings);
    let like = connection.like;
    let mut new = intake::NewLive {
        host: connection.host,
        username: connection.username,
        password: connection.password,
        protocol: connection.protocol,
        port: connection.port,
        head: connection.head,
        overlay: Some(intake::NewLiveOverlay::None),
        ..intake::NewLive::default()
    };
    let invalid = |error: &UserError| {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(project(error, Audience::HOST)),
        )
    };
    if let Some(like) = like {
        let Some(Source::Live(saved)) =
            saved_stream(state, &like).map(|held| held.item.recipe.source)
        else {
            let (status, error) = super::not_found("live stream");
            return Err(super::refuse(Audience::HOST, status, &error));
        };
        new.copy_login(&saved, &defaults, intake::LoginUse::Discovery)
            .map_err(|error| invalid(&error))?;
    }
    // A login sent as empty was cleared on purpose, as when an edited stream is saved: no configured one replaces it.
    if new.username.as_deref() == Some("") {
        defaults.username.clear();
    }
    if new
        .password
        .as_ref()
        .is_some_and(|entered| entered.expose().is_empty())
    {
        defaults.password = Secret::new("");
    }
    let item = intake::live(new, &defaults, &handlers).map_err(|error| invalid(&error))?;
    let env = Environment::of_process();
    match item
        .recipe
        .resolve(&item.id, &item.label, &handlers, &env, &CancelToken::new())
    {
        Ok(Content::LiveVideo(content)) => Ok(content.camera),
        Ok(_) => unreachable!("a live recipe resolves to live video"),
        Err(Interrupt::Failed(error)) => Err(invalid(&error)),
        Err(Interrupt::Cancelled) => unreachable!("nothing cancels this token"),
    }
}

pub(super) async fn events(
    State(state): State<AppState>,
    Json(connection): Json<LiveConnection>,
) -> Result<axum::response::Response, Failure> {
    use axum::{body::Body, http::header, response::IntoResponse};
    let camera = camera(&state, connection)?;
    let inspector =
        live::camera_events::Inspector::open(&camera, live::timeout(&state.settings.state()))
            .map_err(camera_failed)?;
    let lines = futures_util::stream::unfold(
        (inspector, state.stopping.clone()),
        |(mut events, mut stopping)| async move {
            let property = tokio::select! {
                next = events.next_property() => next?,
                _ = stopping.wait_for(|stop| *stop) => return None,
            };
            let line = serde_json::to_vec(&property).map(|mut bytes| {
                bytes.push(b'\n');
                bytes
            });
            Some((line, (events, stopping)))
        },
    );
    Ok((
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(lines),
    )
        .into_response())
}

pub(super) async fn adjust(
    State(state): State<AppState>,
    Json(request): Json<api_types::live::LensRequest>,
) -> Result<StatusCode, Failure> {
    let camera = camera(&state, request.connection)?;
    live::camera_questions::adjust(
        &camera,
        live::timeout(&state.settings.state()),
        &request.id,
        request.action,
    )
    .await
    .map_err(camera_failed)?;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn optics(
    State(state): State<AppState>,
    Json(connection): Json<LiveConnection>,
) -> Result<Json<LiveOptics>, Failure> {
    let camera = camera(&state, connection)?;
    live::camera_questions::optics(&camera, live::timeout(&state.settings.state()))
        .await
        .map(Json)
        .map_err(camera_failed)
}

/// The stream sizes the head of the connection's camera offers.
pub(super) async fn resolutions(
    State(state): State<AppState>,
    Json(request): Json<ResolutionsRequest>,
) -> Result<Json<LiveResolutions>, Failure> {
    let camera = camera(&state, request.connection)?;
    let timeout = live::timeout(&state.settings.state());
    live::camera_questions::resolutions(&camera, timeout)
        .await
        .map(Json)
        .map_err(camera_failed)
}

/// The analytics data sources or the DataHub topics of the connection's camera.
pub(super) async fn sources(
    State(state): State<AppState>,
    Json(request): Json<SourcesRequest>,
) -> Result<Json<SourcesAnswer>, Failure> {
    let camera = camera(&state, request.connection)?;
    let timeout = live::timeout(&state.settings.state());
    let choices = match request.overlay {
        SourcesOverlay::Mqtt => live::camera_questions::analytics_sources(&camera, timeout).await,
        SourcesOverlay::DataHub => live::camera_questions::datahub_topics(&camera, timeout).await,
    }
    .map_err(camera_failed)?;
    let recommendations = state.plugins.handlers().recommendations(&choices);
    Ok(Json(SourcesAnswer {
        choices,
        recommendations,
    }))
}

#[cfg(test)]
mod tests {
    use super::{camera as resolve, defaults};
    use crate::test_support::{TestApp, json};
    use api_types::live::{LiveConnection, LiveItemRef};
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use handlers::Handlers;
    use serde_json::{Value, json};
    use sessions::{
        CursorOptions,
        session::{Command, Handle},
    };
    use std::time::Duration;
    use tokio::{io::AsyncReadExt, net::TcpListener, time::timeout};
    use workspace::store::DocCommand;
    use workspace::{Secret, Source, intake};

    fn post(uri: &str, body: &Value) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    /// A camera on this machine, with its login spelled out so no environment variable decides the outcome.
    fn camera(port: u16) -> Value {
        json!({
            "host": "127.0.0.1", "username": "root", "password": "pw", "protocol": "http", "port": port,
        })
    }

    #[tokio::test]
    async fn a_question_names_what_to_fix_and_reports_a_camera_that_does_not_answer() {
        let test = TestApp::new();
        // Reserve the port without listening so no parallel test can accept these requests.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let port = socket.local_addr().unwrap().port();
        let ask = |connection: Value| {
            post(
                "/api/live/resolutions",
                &json!({ "connection": connection }),
            )
        };

        let (status, body) = test
            .send(ask(json!({ "host": "127.0.0.1", "head": 10000 })))
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(json(&body)["location"], "head");

        // A variable the user names expands silently and goes to the camera, which is not there: the sources
        // question fails the same way.
        let mut sends_a_variable = camera(port);
        sends_a_variable["username"] = "$PATH".into();
        for request in [
            ask(sends_a_variable.clone()),
            post(
                "/api/live/sources",
                &json!({ "connection": camera(port), "overlay": "mqtt" }),
            ),
            post(
                "/api/live/sources",
                &json!({ "connection": camera(port), "overlay": "datahub" }),
            ),
        ] {
            let (status, body) = test.send(request).await;
            assert_eq!(status, StatusCode::BAD_GATEWAY);
            assert_eq!(
                json(&body),
                json!({ "code": "CameraFailed", "params": { "camera": "Unreachable" } })
            );
        }
    }

    /// What the extractor refuses is answered as every other failure is: an `ErrorWire` under the same status.
    #[tokio::test]
    async fn a_body_the_route_cannot_read_is_an_invalid_request_with_the_reason() {
        let test = TestApp::new();
        let unreadable = |body: String| {
            Request::builder()
                .method("POST")
                .uri("/api/live/resolutions")
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap()
        };
        // The message of a long value quotes all of it: the reason is cut, the status and the code are not.
        let long = json!({ "connection": { "protocol": "x".repeat(5000) } }).to_string();
        for (body, status) in [
            (
                r#"{"connection":{"head":"bad"}}"#.to_owned(),
                StatusCode::UNPROCESSABLE_ENTITY,
            ),
            ("{".to_owned(), StatusCode::BAD_REQUEST),
            (long, StatusCode::UNPROCESSABLE_ENTITY),
        ] {
            let (answered, bytes) = test.send(unreadable(body)).await;
            assert_eq!(answered, status);
            let error = json(&bytes);
            assert_eq!(error["code"], "InvalidRequest");
            let reason = error["reason"].as_str().unwrap();
            assert!(
                !reason.is_empty() && reason.len() < 1100,
                "{}",
                reason.len()
            );
        }
    }

    #[tokio::test]
    async fn a_question_like_a_saved_stream_uses_the_login_of_that_session_and_camera() {
        let test = TestApp::new();
        let state = &test.state;
        state
            .settings
            .update("camera.password", |_| Some("CONFIGURED-PASSWORD".into()))
            .unwrap();
        let configured = defaults(&state.settings.state());
        let stream = |host: &str, password: &str| {
            intake::live(
                intake::NewLive {
                    host: Some(host.into()),
                    username: Some("root".into()),
                    password: Some(Secret::new(password)),
                    ..intake::NewLive::default()
                },
                &configured,
                &Handlers::built_in(),
            )
            .unwrap()
        };
        let open = |items| {
            let session = state
                .sessions
                .create(CursorOptions::default(), Default::default())
                .unwrap();
            session
                .command(Command::Content(DocCommand::AddItems {
                    items,
                    open: false,
                }))
                .unwrap();
            session
        };
        // Open the same saved workspace in two windows, then give one copy a different password.
        let saved = stream("cam.local", "SAVED-PASSWORD");
        let by_reference = stream("ref.local", "$PATH");
        let mut copy = saved.clone();
        let Source::Live(recipe) = &mut copy.recipe.source else {
            unreachable!()
        };
        recipe.password = Secret::new("SECOND-PASSWORD");
        let id = saved.id;
        let reference = by_reference.id;
        let first = open(vec![saved, by_reference]);
        let second = open(vec![copy]);
        let in_session = |session: &Handle, item| LiveItemRef {
            session: session.session().to_string(),
            item,
        };
        let password = |host: &str, like, password| {
            let connection = LiveConnection {
                host: Some(host.into()),
                password,
                like,
                ..LiveConnection::default()
            };
            resolve(state, connection)
                .unwrap()
                .login
                .map(|login| login.password.expose().to_owned())
        };
        let like = Some(in_session(&first, id));
        let default = password("cam.local", None, None);
        assert_eq!(default.as_deref(), Some("CONFIGURED-PASSWORD"));
        assert_eq!(
            password("cam.local", like.clone(), None).as_deref(),
            Some("SAVED-PASSWORD")
        );
        assert_eq!(
            password("cam.local", Some(in_session(&second, id)), None).as_deref(),
            Some("SECOND-PASSWORD")
        );
        assert_eq!(password("other.local", like.clone(), None), default);
        // An empty edit keeps a saved literal on the same host, but must never reapply defaults or references.
        let cleared = Some(Secret::default());
        assert_eq!(
            password("cam.local", like.clone(), cleared.clone()).as_deref(),
            Some("SAVED-PASSWORD")
        );
        assert_eq!(
            password("other.local", like, cleared.clone()).unwrap_or_default(),
            ""
        );
        let like = Some(in_session(&first, reference));
        assert_eq!(
            password("ref.local", like.clone(), None),
            Some(std::env::var("PATH").unwrap())
        );
        assert_eq!(password("ref.local", like, cleared).unwrap_or_default(), "");

        let missing = LiveConnection {
            host: Some("ref.local".into()),
            like: Some(in_session(&second, reference)),
            ..LiveConnection::default()
        };
        assert!(matches!(
            resolve(state, missing),
            Err((StatusCode::NOT_FOUND, _))
        ));
    }

    #[tokio::test]
    async fn a_question_to_a_camera_ends_with_the_request_that_asked_it() {
        let test = TestApp::new();
        let camera_end = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = camera_end.local_addr().unwrap().port();
        let asked = test.send(post(
            "/api/live/resolutions",
            &json!({ "connection": camera(port) }),
        ));
        let receive = async {
            let (mut socket, _) = camera_end.accept().await.unwrap();
            socket.read_u8().await.unwrap();
            socket
        };
        // Drop the route future only once the silent camera has received the question.
        let mut connection = tokio::select! {
            _ = asked => panic!("the camera did not answer"),
            socket = timeout(Duration::from_secs(3), receive) => socket.expect("no camera request"),
        };
        timeout(
            Duration::from_secs(2),
            connection.read_to_end(&mut Vec::new()),
        )
        .await
        .expect("the camera connection outlived its request")
        .unwrap();
    }

    /// `PATH` stands for any variable: a reference reads the environment.
    #[tokio::test]
    async fn a_reference_reads_the_environment() {
        let test = TestApp::new();
        let connection = serde_json::from_value::<LiveConnection>(
            json!({ "host": "$PATH", "username": "$PATH", "password": "$PATH" }),
        )
        .unwrap();
        let path = std::env::var("PATH").unwrap();
        let resolved = resolve(&test.state, connection).unwrap();
        assert_eq!(resolved.host, path);
        assert_eq!(resolved.login.unwrap().password.expose(), path);
    }
}
