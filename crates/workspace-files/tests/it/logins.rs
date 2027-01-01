//! Only a local launch can pass a literal login to another process.
use serde_json::{Value, json};
use std::fs;
use workspace::Source;
use workspace_files::{RecoveryFolder, SUFFIX, for_handoff, from_json, load, save};

#[test]
fn logins_survive_local_handoff_but_only_references_reach_either_file() {
    let mqtt = |pass: &str| {
        json!({"mode": "mqtt", "handler": "builtin.ADF_V1_FRAME",
        "broker_host": "broker", "broker_port": 1883, "broker_pass": pass, "source_key": "scene"})
    };
    let camera = |pass: &str| {
        json!({"kind": "live", "id": foundation::ItemId::generate(), "label": "",
        "host": "cam", "protocol": "https", "head": 1, "rtsp_port": 554, "password": pass,
        "overlay": {"mode": "none"}})
    };
    let mut first = camera("session-camera");
    first["url"] = json!("rtsp://user:session-url@cam/stream");
    first["overlay"] = mqtt("session-active");
    first["extra_overlays"] = json!([mqtt("session-extra"), mqtt("$ANALYTICS")]);
    let mut second = camera("$CAMERA");
    second["kept"] = json!({"mqtt": {"broker_host": "broker", "broker_port": 1883,
        "broker_pass": "session-kept", "source_key": "scene"}});
    let work = from_json(&json!({"version": 3, "name": null, "items": [first, second]})).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(format!("live{SUFFIX}"));
    let copy = RecoveryFolder::new(dir.path().join("unsaved"))
        .reserve("live")
        .unwrap();
    save(&work, &file).unwrap();
    copy.write(&work, None).unwrap();

    for path in [&*file, copy.path()] {
        let text = fs::read_to_string(path).unwrap();
        assert!(!text.contains("session-"));
        let doc: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(doc["items"][0]["url"], "rtsp://user@cam/stream");
        assert_eq!(
            doc["items"][0]["extra_overlays"][1]["broker_pass"],
            "$ANALYTICS"
        );
        assert_eq!(doc["items"][1]["password"], "$CAMERA");
        let reopened = load(path).unwrap();
        assert!(
            matches!(&reopened.items[0].recipe.source, Source::Live(stream) if stream.password.is_empty())
        );
    }

    let launch = for_handoff(&work);
    assert_eq!(launch["items"][0]["password"], "session-camera");
    assert_eq!(
        launch["items"][1]["kept"]["mqtt"]["broker_pass"],
        "session-kept"
    );
    assert_eq!(from_json(&launch).unwrap(), work);

    // Preserving an unknown item verbatim must never bypass the password policy.
    let mut invalid = launch;
    invalid["items"][0]["future_field"] = json!(true);
    let error = from_json(&invalid).unwrap_err();
    assert!(error.contains("unreadable live item"));
    assert!(!error.contains("session-camera"));
}
