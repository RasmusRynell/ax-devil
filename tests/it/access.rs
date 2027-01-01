//! Who may reach what: the Local guard, the server password, the headers on every response, the socket limits, and
//! the `serve` command's start-up output.

use crate::{
    common::Backend,
    session_client::{Socket, quiet_config},
    session_socket::of_type,
};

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
    http::{Request, StatusCode},
};
use handlers::Handlers;
use serde_json::{Value, json};
use sessions::{
    Secret,
    session::{Access, Command, Control},
};
use std::{
    fs,
    net::{IpAddr, Ipv4Addr},
    process::{Child, Stdio},
    sync::Arc,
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
    let headers = response.headers();
    let mut directives: Vec<_> = headers["content-security-policy"]
        .to_str()
        .unwrap()
        .split(';')
        .map(str::trim)
        .collect();
    directives.sort_unstable();
    assert_eq!(
        directives,
        [
            "default-src 'self'",
            "font-src 'self' data:",
            "frame-ancestors 'none'",
            "img-src 'self' data: blob:",
            "media-src 'self' blob:",
            "script-src 'self' 'wasm-unsafe-eval'",
            "style-src 'self' 'unsafe-inline'",
            "worker-src 'self' blob:",
        ],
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
        let (status, _) = send(&app, "GET", "/api/info", headers, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{headers:?}");
    }
    // A foreign page cannot reach protected routes, socket upgrades or the app itself either.
    for (method, path) in [
        ("PATCH", "/api/settings"),
        ("GET", "/api/session"),
        ("GET", "/"),
    ] {
        let (status, _) = send(&app, method, path, &foreign, "{}").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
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
async fn a_shared_listener_without_an_owner_password_refuses_owner_routes_but_admits_a_guest() {
    let backend = Backend::start_with(false, Plugins::fixed(Handlers::built_in()), |state| {
        state.policy = Arc::new(Policy::shared(None));
    })
    .await;
    let lan = app(backend.state.clone());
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
    let owner = backend
        .state
        .sessions
        .create(Default::default(), Default::default())
        .unwrap();
    owner
        .command(Command::Control(Control::Share {
            access: Access::Watch,
        }))
        .unwrap();
    let link = owner.state().sharing.as_ref().unwrap().link.to_string();
    let mut guest = Socket::join(&backend.address.to_string(), &link).await;
    let seat = guest.until("Guest seat", of_type("seat")).await;
    assert_eq!(seat["access"], "watch");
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

/// A failed assertion or a startup timeout must still stop and reap the child.
struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn serve_announces_a_generated_password_on_loopback_or_refuses_a_development_build() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path();
    let config = dir.join("default.json");
    quiet_config(&config);
    // Files keep both output streams drained even if startup fails noisily.
    let stdout = dir.join("stdout");
    let stderr = dir.join("stderr");
    let mut server = Server(
        std::process::Command::new(env!("CARGO_BIN_EXE_ax-devil"))
            .arg("--config")
            .arg(config)
            .args(["serve", "--bind", "127.0.0.1", "--port", "0"])
            .args(["--behind-proxy", "--tls"])
            .env("HOME", dir)
            .env("XDG_CONFIG_HOME", dir.join("config"))
            .env("XDG_CACHE_HOME", dir.join("cache"))
            .env("XDG_STATE_HOME", dir.join("state"))
            .env("XDG_DATA_HOME", dir.join("data"))
            .env_remove("AX_DEVIL_SERVER_PASSWORD")
            .env_remove("AX_DEVIL_EXIT_ON_STDIN_CLOSE")
            .stdin(Stdio::null())
            .stdout(fs::File::create(&stdout).unwrap())
            .stderr(fs::File::create(&stderr).unwrap())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(20);
    let exit = loop {
        if let Some(status) = server.0.try_wait().unwrap() {
            break Some(status);
        }
        let printed = fs::read_to_string(&stdout).unwrap();
        if printed.ends_with('\n') && printed.lines().any(|line| line.starts_with("ax-devil: ")) {
            break None;
        }
        assert!(
            Instant::now() < deadline,
            "serve did not announce a URL or exit: {}",
            fs::read_to_string(&stderr).unwrap()
        );
        std::thread::sleep(Duration::from_millis(10));
    };
    drop(server);
    let printed = fs::read_to_string(stdout).unwrap();
    let log = fs::read_to_string(stderr).unwrap();
    if !cfg!(feature = "embed-assets") {
        assert!(exit.is_some_and(|status| !status.success()), "{log}");
        assert!(printed.is_empty(), "{printed:?}");
        assert!(log.contains("make build"), "{log}");
        return;
    }
    assert!(exit.is_none(), "{log}");
    let mut lines = printed.lines();
    let password = lines
        .next()
        .unwrap()
        .strip_prefix("ax-devil server password: ")
        .unwrap();
    assert_eq!(password.len(), 32);
    assert!(password.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let url = lines
        .next()
        .unwrap()
        .strip_prefix("ax-devil: https://127.0.0.1:")
        .unwrap();
    let port = url.strip_suffix(&format!("/#password={password}")).unwrap();
    assert_ne!(port.parse::<u16>().unwrap(), 0);
    assert!(
        !log.contains("plain HTTP"),
        "HTTPS needs no plain HTTP warning: {log}"
    );
}

#[tokio::test]
async fn native_https_serves_wss_playback_without_proxy() {
    use crate::common::{Event, Viewer, WAIT};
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
    let connect = connect_async_tls_with_config(
        format!("wss://{addr}/api/playback"),
        None,
        false,
        Some(Connector::Rustls(Arc::new(client_config))),
    );
    let (socket, _) = tokio::time::timeout(WAIT, connect)
        .await
        .expect("WSS handshake timed out")
        .expect("WSS handshake");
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
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        match tokio::time::timeout_at(deadline, viewer.next())
            .await
            .expect("JPEG fallback timed out")
        {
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
