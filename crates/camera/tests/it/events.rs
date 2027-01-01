//! Event subscriptions against the camera's authenticated WebSocket endpoints.

use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use camera::{ErrorKind, Feed, LiveEvents, Notification, Status, open_events};
use serde_json::{Value, json};
use tokio::time::timeout;

use crate::support::fake_datahub::{Behaviour, FakeDataHub};

const WAIT: Duration = Duration::from_secs(5);
const HEALTH: &str = "tnsaxis:CameraApplicationPlatform/AXISImageHealthAnalytics//.";
const SOUND: &str = "tnsaxis:SoundPressureLevel/AboveThresholdUpper";

async fn request(fake: &mut FakeDataHub) -> (WebSocket, Value) {
    let mut socket = timeout(WAIT, fake.events.recv()).await.unwrap().unwrap();
    let Some(Ok(Message::Text(text))) = timeout(WAIT, socket.recv()).await.unwrap() else {
        panic!("expected a configure request")
    };
    let request: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(request["method"], "events:configure");
    assert_eq!(request["apiVersion"], "1.0");
    assert!(request["context"].as_str().is_some_and(|c| !c.is_empty()));
    (socket, request)
}

async fn send(socket: &mut WebSocket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn accept(socket: &mut WebSocket, request: &Value) {
    send(socket, json!({"apiVersion":"1.0","method":"events:configure","context":request["context"],"data":{}})).await;
}

async fn next(live: &mut LiveEvents) -> Notification {
    match timeout(WAIT, live.events.recv()).await {
        Ok(Some(Feed::Item(event))) => event,
        other => panic!("expected a notification, got {other:?}"),
    }
}

#[tokio::test]
async fn one_subscription_delivers_current_properties_before_and_after_acknowledgement() {
    let mut fake = FakeDataHub::start_tls().await;
    let mut live = open_events(&fake.camera(), &[HEALTH, SOUND]);
    let (mut socket, configure) = request(&mut fake).await;
    assert_eq!(
        configure["params"],
        json!({"eventFilterList":[{"topicFilter":HEALTH},{"topicFilter":SOUND}]})
    );
    let block = "tnsaxis:CameraApplicationPlatform/AXISImageHealthAnalytics/Block";
    send(&mut socket, json!({"method":"events:notify","params":{"notification":{
        "topic":block,"timestamp":1795013351114_i64,"message":{"source":{},"key":{},"data":{"active":"1"}}
    }}})).await;
    accept(&mut socket, &configure).await;
    send(&mut socket, json!({"method":"events:notify","params":{"notification":{
        "topic":SOUND,"timestamp":1795441231994_i64,"message":{"source":{"AudioSource":"AudioDevice0Input0"},"key":{},"data":{"Detected":"0","MaxSPL":"64.535248"}}
    }}})).await;
    let health = next(&mut live).await;
    assert_eq!(
        *live.status.borrow(),
        Status::Live {
            epoch: health.epoch
        }
    );
    assert_eq!(health.topic, block);
    assert_eq!(health.flag("active"), Some(true));
    let sound = next(&mut live).await;
    assert_eq!(sound.topic, SOUND);
    assert_eq!(sound.timestamp_ms, 1795441231994);
    assert_eq!(sound.source["AudioSource"], "AudioDevice0Input0");
    assert_eq!(sound.flag("Detected"), Some(false));
    assert_eq!(sound.flag("MaxSPL"), None);
    assert_eq!(sound.data["MaxSPL"], "64.535248");
    assert_eq!(fake.seen(|seen| seen.token_requests), 2);
    live.close().await;
    assert!(matches!(
        timeout(WAIT, socket.recv()).await,
        Ok(Some(Ok(Message::Close(_))))
    ));
}

#[tokio::test]
async fn rejection_discards_unconfirmed_properties_and_ends_the_subscription() {
    let mut fake = FakeDataHub::start().await;
    let mut live = open_events(&fake.camera(), &[HEALTH]);
    let (mut socket, configure) = request(&mut fake).await;
    send(&mut socket, json!({"method":"events:notify","params":{"notification":{
        "topic":"health","timestamp":40,"message":{"source":{},"key":{},"data":{"active":"true"}}
    }}})).await;
    send(&mut socket, json!({"method":"events:configure","context":configure["context"],"error":{"code":400,"message":"secret"}})).await;
    assert!(timeout(WAIT, live.events.recv()).await.unwrap().is_none());
    let Status::Failed(error) = live.status.borrow().clone() else {
        panic!("expected terminal failure")
    };
    assert_eq!(error.kind, ErrorKind::Unsupported);
    assert!(!error.to_string().contains("secret"));
}

#[tokio::test]
async fn unanswered_ping_invalidates_properties_and_resubscribes_in_a_new_epoch() {
    let mut fake = FakeDataHub::start().await;
    let mut live = open_events(&fake.camera(), &[SOUND]);
    let (mut socket, configure) = request(&mut fake).await;
    accept(&mut socket, &configure).await;
    let notification = json!({"method":"events:notify","params":{"notification":{
        "topic":SOUND,"timestamp":40,"message":{"source":{},"key":{},"data":{"Detected":"false"}}
    }}});
    send(&mut socket, notification.clone()).await;
    assert_eq!(next(&mut live).await.epoch, 0);
    // Do not read from the server socket: tungstenite would answer the ping automatically.
    tokio::time::pause();
    let status = timeout(
        Duration::from_secs(60),
        live.status
            .wait_for(|s| matches!(s, Status::Reconnecting { .. })),
    )
    .await
    .unwrap()
    .unwrap()
    .clone();
    tokio::time::resume();
    assert!(
        matches!(status,Status::Reconnecting{error,next_in} if error.kind == ErrorKind::Lost && !next_in.is_zero())
    );
    let (mut socket, retry) = request(&mut fake).await;
    assert_eq!(configure["params"], retry["params"]);
    send(&mut socket, notification).await;
    accept(&mut socket, &retry).await;
    let fresh = next(&mut live).await;
    assert_eq!(fresh.epoch, 1);
    assert_eq!(*live.status.borrow(), Status::Live { epoch: fresh.epoch });
    assert_eq!(fresh.flag("Detected"), Some(false));
    assert_eq!(live.stats().reconnects, 1);
    live.close().await;
}

#[tokio::test]
async fn events_never_send_basic_credentials_over_plain_http() {
    let fake = FakeDataHub::with(Behaviour {
        basic_only: true,
        ..Behaviour::default()
    })
    .await;
    let mut live = open_events(&fake.camera(), &[SOUND]);
    assert!(timeout(WAIT, live.events.recv()).await.unwrap().is_none());
    assert!(matches!(*live.status.borrow(), Status::Failed(_)));
    assert!(fake.seen(|seen| seen.authorizations.is_empty()));
}
