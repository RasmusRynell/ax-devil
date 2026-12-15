use super::*;
use serde_json::json;

#[test]
fn a_new_live_stream_arrives_with_what_the_user_entered_and_its_password_never_prints() {
    let wire = json!({"type": "Live", "host": "$AX_DEVIL_TARGET_ADDR", "password": "hunter2",
        "overlay": {"mode": "datahub", "topic": "t"}});
    let item: NewItem = serde_json::from_value(wire).unwrap();
    assert!(!format!("{item:?}").contains("hunter2"), "{item:?}");
    let NewItem::Live(new) = item else {
        panic!("a live stream");
    };
    let new = workspace::intake::NewLive::from(*new);
    assert_eq!(new.host.as_deref(), Some("$AX_DEVIL_TARGET_ADDR"));
    assert_eq!(new.password.unwrap().expose(), "hunter2");
    assert_eq!(
        new.overlay,
        Some(workspace::intake::NewLiveOverlay::DataHub(
            workspace::intake::NewDataHub {
                topic: Some("t".into()),
                ..Default::default()
            }
        ))
    );
}

#[tokio::test(start_paused = true)]
async fn take_paced_allows_burst_then_paces_at_rate() {
    let mut bucket = Bucket::new(10, 3);
    for _ in 0..3 {
        assert_eq!(bucket.take_paced(), std::time::Duration::ZERO);
    }
    let wait = bucket.take_paced();
    assert_eq!(wait, std::time::Duration::from_millis(100));
    tokio::time::advance(wait).await;
    assert_eq!(bucket.take_paced(), std::time::Duration::from_millis(100));
    tokio::time::advance(std::time::Duration::from_secs(1)).await;
    for _ in 0..3 {
        assert_eq!(bucket.take_paced(), std::time::Duration::ZERO);
    }
}
