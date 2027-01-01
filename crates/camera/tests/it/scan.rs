//! The network scan against in-process cameras on ephemeral ports: what is sent to whom, rate limits, and stopping.

use crate::support;

use std::time::Duration;

use axum::http::StatusCode;
use camera::{
    Found, Login, ScanLoad, ScanPorts, Scheme, Secret, SignIn, Targets, Web, check, scan,
};
use support::fake_vapix::{Behaviour, FakeVapix, LoginReply, PASSWORD, USER};
use tokio::sync::mpsc;
use tokio::time::{Instant, timeout};

const WAIT: Duration = Duration::from_secs(20);

fn login(user: &str, password: &str) -> Login {
    Login {
        user: user.into(),
        password: Secret::new(password),
    }
}

fn ports(fakes: &[&FakeVapix]) -> ScanPorts {
    ScanPorts::new(fakes.iter().map(|fake| Web {
        scheme: Scheme::Http,
        port: fake.addr.port(),
    }))
}

/// Scans 127.0.0.1 and returns every camera found by the time the scan ends.
async fn scan_loopback(logins: Vec<Login>, ports: ScanPorts) -> Vec<Found> {
    let targets = Targets::parse("127.0.0.1").expect("targets");
    let mut found = scan(targets, logins, ScanLoad::Normal, ports);
    let mut all = Vec::new();
    while let Some(camera) = timeout(WAIT, found.recv()).await.expect("the scan ends") {
        all.push(camera.expect("the scan finishes"));
    }
    all
}

#[tokio::test]
async fn only_the_first_camera_in_port_order_is_signed_in_to_with_the_login_that_works() {
    let http = Web {
        scheme: Scheme::Http,
        port: 80,
    };
    let https = Web {
        scheme: Scheme::Https,
        port: 443,
    };
    for (first, next) in [(https, http), (http, https)] {
        assert_eq!(
            ScanPorts::preferring(first.scheme),
            ScanPorts::new([first, next])
        );
    }

    let not_a_camera = FakeVapix::with(Behaviour {
        brand: "ACME",
        login_for_info: true,
        ..Behaviour::default()
    })
    .await;
    let camera = FakeVapix::start().await;
    let later = FakeVapix::start().await;
    let logins = vec![
        login("", "skipped"),
        login(USER, "wrong"),
        login(USER, PASSWORD),
    ];

    let found = scan_loopback(logins, ports(&[&not_a_camera, &camera, &later])).await;

    assert_eq!(found.len(), 1, "one device per address");
    let found = &found[0];
    assert_eq!(found.web.port, camera.addr.port());
    assert_eq!(found.identity.model, "AXIS Q1656");
    assert_eq!(found.uptime, Some(Duration::from_secs(93784)));
    assert_eq!(
        found.sign_in,
        SignIn::SignedIn {
            login_index: 2,
            architecture: "aarch64".into(),
            soc: "Ambarella CV25".into()
        }
    );
    assert!(
        !not_a_camera.seen().is_empty(),
        "the first port challenged identification"
    );
    assert_eq!(not_a_camera.logins_seen(), 0);
    assert_eq!(
        camera.logins_seen(),
        2,
        "skip the empty user, then try both logins"
    );
    assert!(later.seen().is_empty(), "stop at the first eligible port");
    assert!(
        camera
            .seen()
            .iter()
            .all(|seen| !seen.target.contains(PASSWORD)),
        "no password in a URL"
    );
    assert!(!format!("{found:?}").contains(PASSWORD));
}

async fn hold_logins() -> (FakeVapix, mpsc::UnboundedReceiver<LoginReply>) {
    let (signed, requests) = mpsc::unbounded_channel();
    let camera = FakeVapix::with(Behaviour {
        hold_login: Some(signed),
        ..Behaviour::default()
    })
    .await;
    (camera, requests)
}

async fn next_login(requests: &mut mpsc::UnboundedReceiver<LoginReply>) -> LoginReply {
    timeout(WAIT, requests.recv())
        .await
        .expect("signed request")
        .expect("camera")
}

#[tokio::test]
async fn a_camera_turning_logins_away_for_now_is_asked_again_after_a_wait() {
    let (camera, mut requests) = hold_logins().await;
    let scan = tokio::spawn(scan_loopback(
        vec![login(USER, PASSWORD)],
        ports(&[&camera]),
    ));
    let first = next_login(&mut requests).await;
    let started = Instant::now();
    first
        .send(Some(StatusCode::TOO_MANY_REQUESTS))
        .expect("return HTTP 429");
    let second = next_login(&mut requests).await;
    assert!(
        started.elapsed() >= Duration::from_secs(1),
        "retry waited 1 s after HTTP 429"
    );
    second.send(None).expect("allow the login");
    let found = scan.await.expect("scan");

    assert!(matches!(
        found[0].sign_in,
        SignIn::SignedIn { login_index: 0, .. }
    ));
    assert_eq!(camera.logins_seen(), 2, "the 429, then the retry");
}

#[tokio::test]
async fn dropping_the_receiver_sends_no_further_login() {
    let (camera, mut requests) = hold_logins().await;
    let logins = vec![
        login(USER, "wrong"),
        login(USER, "wrong too"),
        login(USER, PASSWORD),
    ];
    let found = scan(
        Targets::parse("127.0.0.1").expect("targets"),
        logins,
        ScanLoad::Startup,
        ports(&[&camera]),
    );
    let mut reply = next_login(&mut requests).await;
    drop(found);
    // The pending request must be cancelled before the scan's own 2 s request timeout.
    timeout(Duration::from_secs(1), reply.closed())
        .await
        .expect("scan abandoned the signed request");
    assert_eq!(camera.logins_seen(), 1, "the second login was never sent");
}

#[tokio::test]
async fn checking_one_login_on_one_host_tells_if_it_is_accepted_and_sends_nothing_to_a_non_camera()
{
    let camera = FakeVapix::start().await;
    let not_a_camera = FakeVapix::with(Behaviour {
        brand: "ACME",
        ..Behaviour::default()
    })
    .await;
    let addr = std::net::Ipv4Addr::LOCALHOST;
    let web = |fake: &FakeVapix| Web {
        scheme: Scheme::Http,
        port: fake.addr.port(),
    };

    let accepted = check(addr, web(&camera), login(USER, PASSWORD)).await;
    let refused = check(addr, web(&camera), login(USER, "wrong")).await;
    let elsewhere = check(addr, web(&not_a_camera), login(USER, PASSWORD)).await;

    assert!(matches!(
        accepted.map(|found| found.sign_in),
        Some(SignIn::SignedIn { .. })
    ));
    assert_eq!(refused.map(|found| found.sign_in), Some(SignIn::Refused));
    assert!(elsewhere.is_none());
    assert!(
        !not_a_camera.seen().is_empty(),
        "the host reported its brand"
    );
    assert_eq!(not_a_camera.logins_seen(), 0);
}
