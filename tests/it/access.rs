//! Who may reach what: the Local guard, the server password, the headers on every response, the socket limits, and
//! the `serve` command's start-up output.

use crate::session_client;

use ax_devil::{
    AppState,
    access::{ConnectionGate, Limits, Policy, Refused},
    app,
    plugins::Plugins,
    video_cache,
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode},
};
use handlers::Handlers;
use serde_json::{Value, json};
use session_client::quiet_config;
use sessions::Secret;
use std::{
    io::{BufRead, BufReader, Read},
    net::{IpAddr, Ipv4Addr},
    process::{Command, ExitStatus, Stdio},
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};
use tokio::sync::watch;
use tower::ServiceExt;

/// What a state needs to stay alive: its folder, and the stop signal that would end its long-lived connections.
type Keep = (tempfile::TempDir, watch::Sender<bool>);

fn state(policy: impl FnOnce(&Arc<settings::Settings>) -> Policy) -> (AppState, Keep) {
    let folder = tempfile::tempdir().unwrap();
    let settings = Arc::new(settings::Settings::load(&folder.path().join("default.json")).unwrap());
    let cache = folder.path().join("cache");
    let videos = video_cache::start(&settings, &cache);
    let (stop, stopping) = watch::channel(false);
    let policy = policy(&settings);
    let state = AppState::new(
        settings,
        policy,
        videos,
        stopping,
        Plugins::fixed(Handlers::built_in()),
        &cache,
    );
    (state, (folder, stop))
}

fn router(policy: impl FnOnce(&Arc<settings::Settings>) -> Policy) -> (Router, Keep) {
    let (state, keep) = state(policy);
    (app(state), keep)
}

fn shared(password: &str) -> impl FnOnce(&Arc<settings::Settings>) -> Policy {
    let password = Secret::chosen(password.into()).unwrap();
    move |_| Policy::shared(Some(password))
}

/// Sends a request and checks the one thing every response must carry, whatever its status.
async fn send(
    app: &Router,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = app
        .clone()
        .oneshot(
            request
                .header("content-type", "application/json")
                .body(Body::from(body.to_owned()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let headers: HeaderMap = response.headers().clone();
    assert_eq!(
        headers["content-security-policy"],
        "frame-ancestors 'none'; default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; font-src 'self' data:",
        "{method} {path}"
    );
    assert_eq!(headers["x-frame-options"], "DENY", "{method} {path}");
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn the_local_listener_answers_only_pages_it_served_and_every_response_forbids_framing() {
    let (app, _folder) = router(|_| Policy::Local(Secret::chosen("local".into()).unwrap()));
    for host in ["127.0.0.1:7330", "localhost", "[::1]:1"] {
        let origin = format!("http://{host}");
        for headers in [
            vec![("host", host)],
            vec![("host", host), ("origin", &origin)],
        ] {
            let (status, info) = send(&app, "GET", "/api/info", &headers, "").await;
            assert_eq!(status, StatusCode::OK, "{headers:?}");
            assert_eq!(info["owner"], json!(false));
            assert!(info["configIdentity"].is_null());
        }
    }
    for (token, expected) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some("Bearer wrong"), StatusCode::UNAUTHORIZED),
        (Some("Bearer local"), StatusCode::OK),
    ] {
        let mut headers = vec![("host", "127.0.0.1")];
        if let Some(token) = token {
            headers.push(("authorization", token));
        }
        assert_eq!(
            send(&app, "GET", "/api/settings", &headers, "").await.0,
            expected
        );
    }
    let rebound = [("host", "evil.example")];
    let foreign = [("host", "127.0.0.1"), ("origin", "http://evil.example")];
    let opaque = [("host", "127.0.0.1"), ("origin", "null")];
    // The same host and port under another scheme is another origin.
    let secure = [
        ("host", "127.0.0.1:7330"),
        ("origin", "https://127.0.0.1:7330"),
    ];
    for headers in [
        &rebound[..],
        &foreign[..],
        &opaque[..],
        &secure[..],
        &[][..],
    ] {
        for (method, path) in [
            ("GET", "/api/info"),
            ("GET", "/api/settings"),
            ("PATCH", "/api/settings"),
            ("GET", "/api/sessions"),
            ("GET", "/api/handlers"),
            ("GET", "/api/plugins"),
            ("POST", "/api/resolvers/mot_challenge/scan"),
            ("POST", "/api/resolvers/mot_challenge/resolve"),
            ("GET", "/api/session"),
            ("GET", "/api/playback"),
            ("GET", "/"),
        ] {
            let (status, _) = send(&app, method, path, headers, "{}").await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path} {headers:?}");
        }
    }
    let (status, _) = send(&app, "GET", "/missing.js", &[("host", "127.0.0.1")], "").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[cfg(feature = "embed-assets")]
#[tokio::test]
async fn only_the_local_app_can_open_loopback_task_sockets() {
    let (local, _local_folder) = router(|_| Policy::Local(Secret::generate()));
    let (server, _server_folder) = router(shared("secret"));
    for (app, task_sockets) in [(local, true), (server, false)] {
        let request = Request::get("/")
            .header("host", "127.0.0.1:7330")
            .body(Body::empty())
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let policy = response.headers()["content-security-policy"]
            .to_str()
            .unwrap();
        assert_eq!(
            policy
                .split("; ")
                .find(|rule| rule.starts_with("connect-src")),
            task_sockets.then_some("connect-src 'self' ws://127.0.0.1:*/ax-devil-task/")
        );
    }
}

#[tokio::test]
async fn a_server_answers_settings_and_sessions_only_to_the_password() {
    let (state, _folder) = state(shared("secret"));
    let app = app(state);
    let none: [(&str, &str); 0] = [];
    let wrong = [("authorization", "Bearer guess")];
    let right = [("authorization", "Bearer secret")];

    let (_, info) = send(&app, "GET", "/api/info", &none, "").await;
    assert_eq!(info["owner"], json!(false));
    assert_eq!(info["shell"], api_types::SHELL_API);
    let (_, info) = send(&app, "GET", "/api/info", &right, "").await;
    assert_eq!(info["owner"], json!(true));

    for headers in [&none[..], &wrong[..]] {
        for (method, path) in [
            ("GET", "/api/settings"),
            ("PATCH", "/api/settings"),
            ("GET", "/api/sessions"),
            ("GET", "/api/handlers"),
            ("GET", "/api/plugins"),
            ("POST", "/api/resolvers/mot_challenge/scan"),
            ("POST", "/api/resolvers/mot_challenge/resolve"),
        ] {
            let (status, _) = send(&app, method, path, headers, "{}").await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}");
        }
    }
    for path in ["/api/sessions", "/api/handlers", "/api/plugins"] {
        assert_eq!(send(&app, "GET", path, &right, "").await.0, StatusCode::OK);
    }
    // The password holder is an Owner: reads and patches every setting and shortcut, and sees resolved values.
    let (status, settings) = send(&app, "GET", "/api/settings", &right, "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(settings["values"]["storage.cache_dir"], "");
    assert!(settings.get("resolved").is_some());
    let body =
        json!({"set": {"overlays.lane_names": false}, "shortcutsSet": {"exit": null}}).to_string();
    let (status, saved) = send(&app, "PATCH", "/api/settings", &right, &body).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["values"]["overlays.lane_names"], false);
    assert_eq!(saved["shortcuts"]["exit"], json!(null));
}

#[tokio::test]
async fn a_shared_listener_without_an_owner_password_refuses_owner_routes_and_keeps_sockets_open() {
    let (state, _keep) = state(|_| Policy::shared(None));
    let lan = app(state);
    let host = [("host", "192.168.1.20:7340")];
    for path in [
        "/api/settings",
        "/api/sessions",
        "/api/handlers",
        "/api/plugins",
    ] {
        let (status, _) = send(&lan, "GET", path, &host, "").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
    }
    // A plain request is no upgrade, but it reaches the sockets, which the links' holders use.
    for path in ["/api/session", "/api/playback"] {
        let (status, _) = send(&lan, "GET", path, &host, "").await;
        assert_ne!(status, StatusCode::NOT_FOUND, "{path}");
        assert_ne!(status, StatusCode::UNAUTHORIZED, "{path}");
    }
}

#[test]
fn one_peer_or_one_crowd_cannot_use_up_the_sockets() {
    let limits = Limits::default();
    let gate = Arc::new(ConnectionGate::new(limits));
    let peer = |last: u8| IpAddr::V4(Ipv4Addr::new(10, 0, 0, last));

    // A peer may have `peer_pending` sockets waiting for their first message, and `peer_sockets` open in all.
    let mut slots: Vec<_> = (0..limits.peer_pending)
        .map(|_| gate.admit(peer(1)).unwrap())
        .collect();
    assert_eq!(gate.admit(peer(1)).err(), Some(Refused::PeerBusy));
    for slot in &mut slots {
        slot.hello_received();
    }
    slots.extend((limits.peer_pending..limits.peer_sockets).map(|_| {
        let mut slot = gate.admit(peer(1)).unwrap();
        slot.hello_received();
        slot
    }));
    assert_eq!(gate.admit(peer(1)).err(), Some(Refused::PeerBusy));
    drop(slots.pop());
    assert!(gate.admit(peer(1)).is_ok());

    // Enough peers at `peer_pending` each fill `pending` server-wide, and the next peer is turned away too.
    let peers_to_fill = limits.pending / limits.peer_pending;
    let waiting: Vec<_> = (2..2 + peers_to_fill as u8)
        .flat_map(|last| (0..limits.peer_pending).map(move |_| last))
        .map(|last| gate.admit(peer(last)).unwrap())
        .collect();
    assert_eq!(gate.admit(peer(200)).err(), Some(Refused::Busy));
    drop(waiting);
    assert!(gate.admit(peer(200)).is_ok());
}

#[test]
fn behind_a_proxy_only_the_totals_bind() {
    let proxy = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
    let fill = |gate: &Arc<ConnectionGate>, count: usize| {
        (0..count)
            .map(|_| {
                let mut slot = gate.admit(proxy)?;
                slot.hello_received();
                Ok(slot)
            })
            .collect::<Result<Vec<_>, Refused>>()
    };
    let default_limits = Limits::default();
    let direct = Arc::new(ConnectionGate::new(default_limits));
    assert_eq!(
        fill(&direct, default_limits.peer_sockets + 1).err(),
        Some(Refused::PeerBusy)
    );

    let limits = Limits::behind_proxy();
    let proxied = Arc::new(ConnectionGate::new(limits));
    let open = fill(&proxied, limits.sockets).unwrap();
    assert_eq!(proxied.admit(proxy).err(), Some(Refused::Busy));
    drop(open);
}

/// Starts `serve --port 0` with its own home and returns what it prints to stdout and stderr, and how it ended: its
/// exit status, or `None` when it was still running once it had announced its URL and was killed.
fn serve_output(extra: &[&str]) -> (Vec<String>, String, Option<ExitStatus>) {
    let home = tempfile::tempdir().unwrap();
    quiet_config(&home.path().join("default.json"));
    let mut child = Command::new(env!("CARGO_BIN_EXE_ax-devil"))
        .arg("--config")
        .arg(home.path().join("default.json"))
        .args(["serve", "--port", "0"])
        .args(extra)
        .env("HOME", home.path())
        .env("XDG_STATE_HOME", home.path().join("state"))
        .env_remove("AX_DEVIL_SERVER_PASSWORD")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let (lines, received) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    let mut printed = Vec::new();
    // The URL line ends the announcement; a failed start closes stdout instead.
    while let Ok(line) = received.recv_timeout(Duration::from_secs(20)) {
        let done = line.starts_with("ax-devil: ");
        printed.push(line);
        if done {
            break;
        }
    }
    // Closed stdout comes before the exit is reapable, so a start that failed is waited for, not sampled.
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut exit = child.try_wait().unwrap();
    while exit.is_none()
        && printed
            .last()
            .is_none_or(|line| !line.starts_with("ax-devil: "))
    {
        if Instant::now() > deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
        exit = child.try_wait().unwrap();
    }
    if exit.is_none() {
        child.kill().unwrap();
        child.wait().unwrap();
    }
    let mut log = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut log)
        .unwrap();
    (printed, log, exit)
}

#[test]
fn serve_prints_a_generated_password_and_warns_about_plain_http_off_loopback() {
    if !cfg!(feature = "embed-assets") {
        let (printed, log, exit) = serve_output(&[]);
        assert!(exit.is_some_and(|status| !status.success()), "{log}");
        assert!(printed.is_empty(), "{printed:?}");
        assert!(log.contains("make build"), "{log}");
        return;
    }
    let (printed, log, exit) = serve_output(&["--bind", "0.0.0.0"]);
    assert!(exit.is_none(), "{log}");
    let password = printed[0]
        .strip_prefix("ax-devil server password: ")
        .unwrap();
    assert_eq!(password.len(), 32);
    assert!(password.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let url = printed[1].strip_prefix("ax-devil: https://").unwrap();
    assert!(url.ends_with(&format!("/#password={password}")), "{url}");
    assert!(
        !log.contains("plain HTTP"),
        "off-loopback defaults to native HTTPS: {log}"
    );

    let (printed, log, exit) = serve_output(&["--bind", "0.0.0.0", "--no-tls"]);
    assert!(exit.is_none(), "{log}");
    let password = printed[0]
        .strip_prefix("ax-devil server password: ")
        .unwrap();
    let url = printed[1].strip_prefix("ax-devil: http://").unwrap();
    assert!(url.ends_with(&format!("/#password={password}")), "{url}");
    assert_eq!(log.matches("WARN").count(), 1, "{log}");
    assert!(log.contains("plain HTTP"), "{log}");

    let (printed, log, exit) = serve_output(&["--bind", "0.0.0.0", "--behind-proxy"]);
    assert!(exit.is_none(), "{log}");
    assert!(printed[1].starts_with("ax-devil: http://"));
    let (printed, log, exit) = serve_output(&["--behind-proxy", "--tls"]);
    assert!(exit.is_none(), "{log}");
    assert!(printed[1].starts_with("ax-devil: https://"));

    let (_, log, _) = serve_output(&[]);
    assert!(!log.contains("WARN"), "loopback needs no warning: {log}");
}

#[tokio::test]
async fn native_https_serves_wss_playback_without_proxy() {
    use crate::common::{Backend, Event, Viewer};
    use api_types::playback::{Direction, FLAG_KEYFRAME, LAYOUT_JPEG};
    use ax_devil::share::tls::{
        DEFAULT_MAX_PER_IP_HANDSHAKES, TlsListener, load_or_generate_self_signed,
    };
    use rustls::pki_types::{CertificateDer, pem::PemObject};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{Connector, connect_async_tls_with_config};

    let backend = Backend::start_with(false, Plugins::fixed(Handlers::built_in()), |state| {
        state.policy = Arc::new(Policy::shared(None));
    })
    .await;
    let video_id = backend
        .add(&crate::common::fixture("cfr_h264_gop10_bf2.mp4"))
        .await;
    let router = app(backend.state.clone());

    let tls_dir = tempfile::tempdir().unwrap();
    let server_config = load_or_generate_self_signed(tls_dir.path(), None).expect("tls config");
    let cert_der = CertificateDer::from_pem_file(tls_dir.path().join("cert.pem")).expect("cert");

    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = tcp.local_addr().unwrap();
    let tls_listener =
        TlsListener::new(tcp, server_config, Some(DEFAULT_MAX_PER_IP_HANDSHAKES)).unwrap();
    let server = tokio::spawn(tls_listener.serve(router, backend.state.stopping.clone()));

    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert_der).unwrap();
    let client_config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    let (socket, _) = connect_async_tls_with_config(
        format!("wss://{addr}/api/playback"),
        None,
        false,
        Some(Connector::Rustls(Arc::new(client_config))),
    )
    .await
    .expect("wss WebSocket handshake");
    let mut viewer = Viewer {
        socket,
        close_code: None,
        cached: Vec::new(),
    };
    viewer
        .open_webcodecs(&video_id.ticket(), Some(0), Some(vec!["h264".into()]))
        .await;
    assert!(viewer.opened().await.encoded.is_some());
    let Event::EncodedPacket(packet) = viewer.next().await else {
        panic!("expected a compressed keyframe over WSS");
    };
    assert_eq!(packet.sequence_id, 0);
    assert_ne!(packet.flags & FLAG_KEYFRAME, 0);
    assert!(!packet.data.is_empty());

    // A group that cannot fit must fall back over the same secure connection, including the pending seek.
    backend.videos.set_allowance(0);
    viewer.want(70, 0, 0, Direction::Forward).await;
    loop {
        match viewer.next().await {
            Event::EncodedPacket(_) => continue, // Already sent for the initial window.
            Event::Frame(frame) => {
                assert_eq!((frame.sequence_id, frame.layout), (70, LAYOUT_JPEG));
                assert!(frame.planes.starts_with(&[0xff, 0xd8]));
                break;
            }
            _ => panic!("expected JPEG fallback on the existing socket"),
        }
    }
    server.abort();
}
