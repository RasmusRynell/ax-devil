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
