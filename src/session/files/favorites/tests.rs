use super::*;
use crate::session::{WorkspaceStorage, live::defaults};
use handlers::Handlers;
use serde_json::{Value, json};
use workspace_files::{Recents, RecoveryFolder};

fn storage(folder: &Path) -> WorkspaceFiles {
    WorkspaceFiles::new(Some(WorkspaceStorage {
        recents: Recents::new(folder.join("recent.json")),
        recovery: RecoveryFolder::new(folder.join("unsaved")),
    }))
}

#[tokio::test]
async fn editing_a_v1_favorite_keeps_other_launches_and_refuses_unreadable_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("favorites.json");
    let files = storage(dir.path());
    let settings = settings::Settings::load(&dir.path().join("settings.json")).unwrap();
    let edit = || {
        files.change_favorites(
            serde_json::from_value(json!({"type":"edit","id":"clip","name":"Edited",
            "launch":{"type":"item","recipe":{"type":"Video","path":"new.mp4","overlays":[]}}}))
            .unwrap(),
            Plugins::fixed(Handlers::built_in()),
            defaults(&settings.state()),
        )
    };
    std::fs::write(
        &path,
        include_bytes!("../../../../fixtures/compat/favorites-v1.json"),
    )
    .unwrap();
    let read =
        async || serde_json::to_value(storage(dir.path()).favorites().await.unwrap()).unwrap();
    let before = read().await;
    assert_eq!(
        before[3]["launch"]["recipe"]["overlays"][0]["handler"],
        "MOT_FILE"
    );
    edit().await.unwrap();
    let after = read().await;
    assert_eq!(after[3]["name"], "Edited");
    assert_eq!(
        &after.as_array().unwrap()[..3],
        &before.as_array().unwrap()[..3]
    );
    let stream = &after[0]["launch"]["recipe"];
    assert_eq!(stream["overlay"]["broker_pass"], "$MQTT");
    assert_eq!(stream["password"], "$PASSWORD");
    assert_eq!(stream["kept_datahub"]["channel"], 2);
    assert!(stream["port"].is_null());
    assert_eq!(after[1]["launch"]["command"], "missing.count");
    assert_eq!(after[1]["launch"]["options"]["class"], "car");
    assert_eq!(
        after[2]["launch"]["recipe"]["resolver"],
        "python-runs.python-runs"
    );

    for (unsupported, newer) in [
        ("{", false),
        (r#"{"version":1,"favorites":[{}]}"#, false),
        (r#"{"version":2,"launches":{}}"#, true),
    ] {
        std::fs::write(&path, unsupported).unwrap();
        let change = FavoriteChange::Create {
            name: "New".into(),
            launch: serde_json::from_value(
                json!({"type":"item","recipe":{"type":"Video","path":"new.mp4","overlays":[]}}),
            )
            .unwrap(),
        };
        let Err(error) = files
            .change_favorites(
                change,
                Plugins::fixed(Handlers::built_in()),
                defaults(&settings.state()),
            )
            .await
        else {
            panic!("rewrote unreadable favorites")
        };
        assert_eq!(error.kind() == io::ErrorKind::Unsupported, newer);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), unsupported);
    }
}

#[tokio::test]
async fn live_favorites_keep_references_and_reject_literal_logins_without_changing_disk() {
    let dir = tempfile::tempdir().unwrap();
    let files = storage(dir.path());
    let settings = settings::Settings::load(&dir.path().join("settings.json")).unwrap();
    let plugins = Plugins::fixed(Handlers::built_in());
    let change = |request| {
        let mut live = defaults(&settings.state());
        live.username = "configured".into();
        live.password = workspace::Secret::new("configured");
        files.change_favorites(
            serde_json::from_value(request).unwrap(),
            plugins.clone(),
            live,
        )
    };
    let launch = json!({"type":"item","recipe":{"type":"Live","host":"$CAM",
        "overlay":{"mode":"mqtt","broker_host":"broker","broker_user":"$USER","broker_pass":"$PASS"}}});
    let list = change(json!({"type":"create","name":"Gate","launch":launch}))
        .await
        .unwrap();
    let saved = serde_json::to_value(list).unwrap();
    let recipe = &saved[0]["launch"]["recipe"];
    assert_eq!(recipe["label"], "Gate");
    assert_eq!(recipe["overlay"]["broker_pass"], "$PASS");
    assert!(!recipe.to_string().contains("configured"));
    for fields in [
        json!({"username":"literal"}),
        json!({"password":"literal"}),
        json!({"host":"user:literal@cam"}),
        json!({"url":"rtsp://user:literal@cam/stream"}),
        json!({"overlay":{"mode":"mqtt","broker_pass":"literal"}}),
        json!({"kept_mqtt":{"broker_user":"literal"}}),
        json!({"kept_mqtt":{"broker_pass":"literal"}}),
        json!({"found":"cam"}),
        json!({"head":0}),
    ] {
        let mut edit = launch.clone();
        edit["recipe"]
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        assert!(
            change(json!({"type":"edit","id":saved[0]["id"],"name":"Changed","launch":edit}))
                .await
                .is_err()
        );
    }
    assert_eq!(
        serde_json::to_value(files.favorites().await.unwrap()).unwrap(),
        saved
    );
}

#[tokio::test]
async fn plugin_favorites_validate_inputs_at_save_and_survive_uninstall() {
    let dir = tempfile::tempdir().unwrap();
    let files = storage(dir.path());
    let settings = settings::Settings::load(&dir.path().join("settings.json")).unwrap();
    let plugins = Plugins::new(Ok(dir.path().join("plugins.json")), Handlers::built_in());
    plugins
        .install(Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/fixtures/plugins/derived-demo"
        )))
        .unwrap();
    let save = |options: Value| {
        let request = json!({"type":"create","name":"Count","launch":{"type":"plugin",
            "command":"derived-demo.derived-count-run","lanes":{"lane":"truth"},"options":options}});
        files.change_favorites(
            serde_json::from_value(request).unwrap(),
            plugins.clone(),
            defaults(&settings.state()),
        )
    };
    assert!(save(json!({"out": 42})).await.is_err());
    save(json!({"out":"results"})).await.unwrap();
    plugins.remove("derived-demo").unwrap();
    let saved = serde_json::to_value(files.favorites().await.unwrap()).unwrap();
    assert_eq!(saved[0]["launch"]["lanes"]["lane"], "truth");
    assert_eq!(
        saved[0]["launch"]["options"]["out"],
        json!(std::env::current_dir().unwrap().join("results"))
    );
}
