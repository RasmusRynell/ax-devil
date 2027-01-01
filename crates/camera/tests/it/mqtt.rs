//! MQTT analytics against an in-process camera and broker: the publisher lease, reconnects, refusals, overflow.

use crate::support;

use std::sync::Arc;
use std::time::Duration;

use camera::{
    Broker, Camera, ErrorKind, Feed, Host, LiveMessages, Login, Message, Reconnect, Refusal,
    Secret, SourceKey, Status, open_mqtt,
};
use serde_json::{Value, json};
use support::fake_broker::{self, Behaviour, FakeBroker};
use support::fake_vapix::{self, Create, FakeVapix};
use tokio::time::{sleep, timeout};

mod sources;

const KEY: &str = "com.axis.analytics_scene_description.v0.beta#1";
const FAST: Reconnect = Reconnect {
    first: Duration::from_millis(20),
    max: Duration::from_millis(100),
    silence: None,
};

fn broker_for(fake: &FakeBroker, password: &str) -> Broker {
    let mut broker = Broker::new(Host::parse("127.0.0.1").expect("host"));
    broker.port = fake.addr.port();
    broker.login = Some(Login {
        user: fake_broker::USER.into(),
        password: Secret::new(password),
    });
    broker
}

fn broker_without_login(fake: &FakeBroker) -> Broker {
    let mut broker = Broker::new(Host::parse("127.0.0.1").expect("host"));
    broker.port = fake.addr.port();
    broker
}

fn open(camera: &Camera, broker: &Broker) -> LiveMessages {
    open_mqtt(camera, broker, SourceKey(KEY.into()), FAST)
}

async fn status_where(live: &mut LiveMessages, matches: impl Fn(&Status) -> bool) -> Status {
    let status = timeout(
        Duration::from_secs(10),
        live.status.wait_for(|s| matches(s)),
    )
    .await
    .expect("the status did not come")
    .expect("status channel");
    status.clone()
}

async fn live(live: &mut LiveMessages, epoch: u32) {
    status_where(live, |s| *s == Status::Live { epoch }).await;
}

async fn next_item(live: &mut LiveMessages) -> Message {
    match timeout(Duration::from_secs(10), live.messages.recv()).await {
        Ok(Some(Feed::Item(message))) => message,
        other => panic!("expected a message, got {other:?}"),
    }
}

fn publishers(fake: &FakeVapix) -> Vec<Value> {
    fake.analytics(|a| a.publishers.clone())
}

#[tokio::test]
async fn a_publisher_is_created_for_the_subscription_and_everything_is_restored_on_close() {
    let vapix = FakeVapix::start().await;
    vapix.analytics(|a| {
        a.state = "active";
        a.config["clientId"] = "ax-devil-site".into();
    });
    let broker = FakeBroker::with(Behaviour {
        require_login: true,
        ..Behaviour::default()
    })
    .await;
    let before = camera_state(&vapix);
    let mut messages = open(&vapix.camera(), &broker_for(&broker, fake_broker::PASSWORD));
    live(&mut messages, 0).await;

    let during = publishers(&vapix);
    assert_eq!(during.len(), before.2.len() + 1);
    let ours = during.last().expect("publisher");
    let topic = ours["mqtt_topic"].as_str().expect("topic").to_owned();
    assert_eq!(ours["data_source_key"], KEY);
    assert_eq!(ours["use_topic_prefix"], false);
    assert_eq!(broker.filters(), [topic.as_str()]);
    vapix.analytics(|a| {
        assert_eq!(a.config["server"]["host"], "127.0.0.1");
        assert_eq!(a.config["server"]["port"], broker.addr.port());
        assert_eq!(a.config["username"], fake_broker::USER);
        assert_eq!(a.config["password"], fake_broker::PASSWORD);
        assert_eq!(a.state, "active");
    });

    broker.publish(&format!("{topic}-other"), b"<other/>");
    broker.publish(&topic, b"<scene/>");
    let message = next_item(&mut messages).await;
    assert_eq!(
        (message.topic.as_str(), &message.payload[..], message.epoch),
        (topic.as_str(), &b"<scene/>"[..], 0)
    );

    messages.close().await;
    assert_eq!(camera_state(&vapix), before);
}

#[tokio::test]
async fn a_matching_publisher_is_reused_and_left_in_place() {
    let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
    let camera = vapix.camera();
    // No broker password, so the configuration the first one leaves behind can still be restored by the second.
    // Dropped without close: the publisher it created stays, as the warning says.
    let mut leaked = open(&camera, &broker_without_login(&broker));
    live(&mut leaked, 0).await;
    let mut status = leaked.status.clone();
    drop(leaked);
    support::ended(&mut status).await;
    let left = publishers(&vapix);
    assert_eq!(left.len(), 2);

    let mut messages = open(&camera, &broker_without_login(&broker));
    live(&mut messages, 0).await;
    assert_eq!(publishers(&vapix), left, "reused, not duplicated");
    vapix.analytics(|a| {
        let ours = a
            .configured
            .iter()
            .filter(|config| config["server"]["port"] == broker.addr.port());
        assert!(
            ours.clone().count() >= 2,
            "both subscriptions configured the camera"
        );
        for config in ours {
            let keys = config.as_object().expect("object");
            assert!(
                !keys.contains_key("username") && !keys.contains_key("password"),
                "{config}"
            );
        }
    });
    messages.close().await;
    assert_eq!(publishers(&vapix), left, "not ours to remove");
}

#[tokio::test]
async fn a_refused_subscription_is_terminal_and_the_camera_is_restored_first() {
    let vapix = FakeVapix::start().await;
    let broker = FakeBroker::with(Behaviour {
        refuse_subscriptions: true,
        ..Behaviour::default()
    })
    .await;
    let before = camera_state(&vapix);
    let mut messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
    let status = status_where(&mut messages, |s| matches!(s, Status::Failed(_))).await;
    let Status::Failed(error) = status else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::BrokerRefused(Refusal::NotAuthorized));
    assert_eq!(camera_state(&vapix), before);
    assert_eq!(broker.connects(), 1, "no retry");
}

#[tokio::test]
async fn refused_credentials_are_terminal_with_no_retry_and_the_password_is_never_shown() {
    let vapix = FakeVapix::start().await;
    let broker = FakeBroker::with(Behaviour {
        require_login: true,
        ..Behaviour::default()
    })
    .await;
    let before = camera_state(&vapix);
    let wrong = "wrong-broker-password-5521";
    let broker_login = broker_for(&broker, wrong);
    let mut messages = open(&vapix.camera(), &broker_login);
    let status = status_where(&mut messages, |s| matches!(s, Status::Failed(_))).await;
    let Status::Failed(error) = &status else {
        unreachable!()
    };
    assert_eq!(
        error.kind,
        ErrorKind::BrokerRefused(Refusal::BadCredentials)
    );
    support::ended(&mut messages.status).await;
    assert_eq!(broker.connects(), 1, "no retry");
    assert_eq!(camera_state(&vapix), before);
    let shown = format!("{status:?} {error} {broker_login:?} {messages:?}");
    assert!(!shown.contains(wrong), "{shown}");
}

#[tokio::test]
async fn a_dropped_broker_connection_comes_back_as_the_next_epoch() {
    let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
    let mut messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
    live(&mut messages, 0).await;
    let leased = publishers(&vapix);
    let writes = vapix.analytics(|a| a.configured.len());
    let topic = leased.last().expect("publisher")["mqtt_topic"]
        .as_str()
        .expect("topic")
        .to_owned();

    broker.drop_connections();
    let Status::Reconnecting { error, .. } =
        status_where(&mut messages, |s| matches!(s, Status::Reconnecting { .. })).await
    else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::Lost);
    live(&mut messages, 1).await;
    assert_eq!(messages.stats().reconnects, 1);
    broker.publish(&topic, b"again");
    assert_eq!(next_item(&mut messages).await.epoch, 1);
    assert_eq!(publishers(&vapix), leased);
    assert_eq!(vapix.analytics(|a| a.state), "active");
    assert_eq!(vapix.analytics(|a| a.configured.len()), writes);
    messages.close().await;
}

/// The camera's MQTT client settings, whether it is active, and its publishers.
fn camera_state(fake: &FakeVapix) -> (Value, &'static str, Vec<Value>) {
    fake.analytics(|a| (a.config.clone(), a.state, a.publishers.clone()))
}

#[tokio::test]
async fn a_second_subscription_to_a_held_camera_is_busy_and_changes_nothing() {
    let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
    let camera = vapix.camera();
    let before = camera_state(&vapix);
    let mut first = open(&camera, &broker_for(&broker, "unused"));
    live(&mut first, 0).await;
    let during = camera_state(&vapix);

    let mut second = open(&camera, &broker_for(&broker, "unused"));
    let Status::Failed(error) = status_where(&mut second, |s| matches!(s, Status::Failed(_))).await
    else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::Busy);
    assert_eq!(
        camera_state(&vapix),
        during,
        "the second one left the camera alone"
    );
    assert_eq!(broker.connects(), 1, "and never reached the broker");
    let topic = publishers(&vapix).last().expect("publisher")["mqtt_topic"]
        .as_str()
        .expect("topic")
        .to_owned();
    broker.publish(&topic, b"still here");
    assert_eq!(&next_item(&mut first).await.payload[..], b"still here");

    first.close().await;
    assert_eq!(camera_state(&vapix), before);
    // Closed, so the camera is free again, and the new subscriber has an id of its own.
    let mut third = open(&camera, &broker_for(&broker, "unused"));
    live(&mut third, 0).await;
    third.close().await;
    let ids = broker.client_ids();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert_eq!(camera_state(&vapix), before);
}

#[tokio::test]
async fn a_release_that_fails_is_reported_instead_of_a_plain_close() {
    let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
    vapix.analytics(|a| a.fail_deletes = true);
    let before = camera_state(&vapix);
    let mut messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
    live(&mut messages, 0).await;
    let id = publishers(&vapix).last().expect("publisher")["id"]
        .as_str()
        .expect("id")
        .to_owned();
    let status = messages.status.clone();
    messages.close().await;

    let Status::Failed(error) = status.borrow().clone() else {
        panic!("a failed release is not Closed: {:?}", status.borrow());
    };
    assert!(error.detail().contains("was not restored"), "{error}");
    assert!(
        error.detail().contains(&id),
        "it says which publisher may remain: {error}"
    );
    let after = camera_state(&vapix);
    assert_eq!(
        (&after.0, after.1),
        (&before.0, before.1),
        "the client settings were still restored"
    );
    assert_eq!(after.2.len(), before.2.len() + 1);
}

async fn hold_creation() -> (FakeVapix, Arc<Create>) {
    let create = Arc::new(Create::default());
    let vapix = FakeVapix::with(fake_vapix::Behaviour {
        create: Some(Arc::clone(&create)),
        ..fake_vapix::Behaviour::default()
    })
    .await;
    (vapix, create)
}

#[tokio::test]
async fn closing_during_acquisition_waits_for_it_and_leaves_the_camera_clean() {
    let (vapix, create) = hold_creation().await;
    let broker = FakeBroker::start().await;
    let before = camera_state(&vapix);
    let messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
    timeout(Duration::from_secs(5), create.accepted.notified())
        .await
        .expect("authenticated create");
    let status = messages.status.clone();
    let close = messages.close();
    tokio::pin!(close);
    tokio::time::pause();
    assert!(
        timeout(Duration::from_secs(1), &mut close).await.is_err(),
        "closed with creation pending"
    );
    tokio::time::resume();
    create.apply.notify_one();
    timeout(Duration::from_secs(5), close)
        .await
        .expect("close after creation");
    assert_eq!(*status.borrow(), Status::Closed);
    assert_eq!(vapix.analytics(|a| a.created), 1);
    assert_eq!(camera_state(&vapix), before);
}

#[tokio::test]
async fn publications_above_10_kib_arrive_and_ones_above_the_limit_end_the_subscription() {
    let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
    let before = camera_state(&vapix);
    let mut messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
    live(&mut messages, 0).await;
    let topic = publishers(&vapix).last().expect("publisher")["mqtt_topic"]
        .as_str()
        .expect("topic")
        .to_owned();

    broker.publish(&topic, &vec![b'x'; 20 * 1024]);
    assert_eq!(next_item(&mut messages).await.payload.len(), 20 * 1024);

    broker.publish(&topic, &vec![b'x'; 5 * 1024 * 1024]);
    let Status::Failed(error) =
        status_where(&mut messages, |s| matches!(s, Status::Failed(_))).await
    else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::Unsupported);
    assert_eq!(broker.connects(), 1, "no reconnect loop");
    assert_eq!(camera_state(&vapix), before);
}

#[tokio::test]
async fn unrestorable_client_settings_are_refused_before_anything_changes() {
    let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
    let original = vapix.analytics(|a| a.config.clone());
    let masked = |id: &str| {
        let mut config = original.clone();
        config["clientId"] = id.into();
        config["password"] = "*****".into();
        config
    };
    let reply = |state: &str, config: Value| json!({"apiVersion": "1.0", "data": {"status": {"state": state}, "config": config}});
    for response in [
        reply("inactive", masked("old-client")),
        reply("active", masked("old-client")),
        reply("active", masked("ax-devil-site")),
        reply("active", masked("ax-devil-0123456789abcdeg")),
        reply("active", masked("ax-devil/temp/site")),
        reply("active", masked("ax-devil/temp/ABCDEF12")),
        reply(
            "active",
            json!({"clientId": "old-client", "password": true}),
        ),
        reply("active", json!({})),
        reply("inactive", json!("unreadable")),
        reply("unknown", original),
        json!({"apiVersion": "1.0"}),
        json!({"apiVersion": "1.0", "data": []}),
    ] {
        vapix.analytics(|a| a.status_reply = Some(response));
        let before = camera_state(&vapix);
        let mut messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
        let status = status_where(&mut messages, |s| !matches!(s, Status::Connecting)).await;
        assert!(
            matches!(&status, Status::Failed(e) if e.kind == ErrorKind::Unrestorable),
            "{status:?}"
        );
        support::ended(&mut messages.status).await;
        assert!(vapix.analytics(|a| a.configured.is_empty()));
        assert_eq!(camera_state(&vapix), before);
        assert_eq!(broker.connects(), 0);
        messages.close().await;
    }
}

#[tokio::test]
async fn a_publisher_whose_creation_timed_out_is_removed_once_the_camera_has_applied_it() {
    let (vapix, create) = hold_creation().await;
    let broker = FakeBroker::start().await;
    let before = camera_state(&vapix);
    let camera = vapix.camera();
    let mut messages = open(&camera, &broker_for(&broker, "unused"));
    timeout(Duration::from_secs(5), create.accepted.notified())
        .await
        .expect("authenticated create");
    // Let the request expire, then apply it while the client is waiting to clean up.
    tokio::time::pause();
    sleep(camera.timeout + camera.timeout / 2).await;
    create.apply.notify_one();
    tokio::time::advance(camera.timeout / 2).await;
    tokio::time::resume();
    let Status::Reconnecting { error, .. } =
        status_where(&mut messages, |s| matches!(s, Status::Reconnecting { .. })).await
    else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::TimedOut);
    // Closing finishes what is in flight and gives the camera back before it returns.
    let status = messages.status.clone();
    messages.close().await;
    assert_eq!(*status.borrow(), Status::Closed);
    assert_eq!(vapix.analytics(|a| a.created), 1);
    assert_eq!(camera_state(&vapix), before);
}

#[tokio::test]
async fn cameras_on_one_host_with_different_ports_get_their_own_topic_and_client_id() {
    let (first, second) = (FakeVapix::start().await, FakeVapix::start().await);
    let broker = FakeBroker::start().await;
    let mut one = open(&first.camera(), &broker_for(&broker, "unused"));
    let mut two = open(&second.camera(), &broker_for(&broker, "unused"));
    live(&mut one, 0).await;
    live(&mut two, 0).await;
    let topic =
        |fake: &FakeVapix| publishers(fake).last().expect("publisher")["mqtt_topic"].clone();
    let client = |fake: &FakeVapix| fake.analytics(|a| a.config["clientId"].clone());
    assert_ne!(topic(&first), topic(&second));
    assert_ne!(client(&first), client(&second));
    one.close().await;
    two.close().await;
}

#[tokio::test]
async fn a_leftover_of_this_crate_or_the_python_client_is_taken_over_and_left_inactive() {
    for client_id in ["ax-devil-0123456789abcdef", "ax-devil/temp/1caf284c"] {
        let (vapix, broker) = (FakeVapix::start().await, FakeBroker::start().await);
        // What an interrupted run leaves: its client id, a password the camera will not reveal, and an active client.
        vapix.analytics(|a| {
            a.config["clientId"] = client_id.into();
            a.config["password"] = "*****".into();
            a.state = "active";
        });
        let publishers_before = publishers(&vapix);
        let mut messages = open(&vapix.camera(), &broker_for(&broker, "unused"));
        live(&mut messages, 0).await;
        let status = messages.status.clone();
        messages.close().await;
        assert_eq!(*status.borrow(), Status::Closed, "{client_id}");
        assert_eq!(vapix.analytics(|a| a.state), "inactive", "{client_id}");
        let config = vapix.analytics(|a| a.config.clone());
        assert!(
            config.get("username").is_none() && config.get("password").is_none(),
            "{client_id}: the broker login is cleared: {config}"
        );
        assert_eq!(publishers(&vapix), publishers_before, "{client_id}");
    }
}
