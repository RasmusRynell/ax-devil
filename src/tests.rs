use super::*;
use crate::test_support::{TestApp, json};
use axum::{body::Body, http::Request};

async fn get(path: &str) -> (StatusCode, Vec<u8>) {
    let test = TestApp::new();
    test.send(Request::builder().uri(path).body(Body::empty()).unwrap())
        .await
}

fn patch(body: &str) -> Request<Body> {
    Request::builder()
        .method("PATCH")
        .uri("/api/settings")
        .header("host", "127.0.0.1")
        .header("content-type", "application/json")
        .body(Body::from(body.to_owned()))
        .unwrap()
}

#[tokio::test]
async fn release_builds_serve_the_frontend_and_development_builds_leave_it_to_vite() {
    let (status, body) = get("/").await;
    if cfg!(feature = "embed-assets") {
        assert_eq!(status, StatusCode::OK);
        assert!(String::from_utf8_lossy(&body).contains("<div id=\"root\">"));
    } else {
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    assert_eq!(get("/missing.js").await.0, StatusCode::NOT_FOUND);
    assert_eq!(get("/api/missing").await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn info_identifies_the_backend_and_its_build() {
    let (status, body) = get("/api/info").await;
    assert_eq!(status, StatusCode::OK);
    let info = json(&body);
    assert_eq!(info["app"], "ax-devil");
    assert_eq!(info["api"], api_version());
    assert_eq!(info["development"], !cfg!(feature = "embed-assets"));
}

fn get_settings_request() -> Request<Body> {
    Request::builder()
        .uri("/api/settings")
        .body(Body::empty())
        .unwrap()
}

#[tokio::test]
async fn a_patch_changes_only_the_keys_it_names_and_a_refused_one_changes_nothing() {
    let test = TestApp::new();
    let (_, body) = test.send(get_settings_request()).await;
    let first = json(&body);
    assert_eq!(first["shortcuts"]["save-workspace"], "Ctrl+S");
    // The default password is a reference, and what it gives is never sent; the owner is told where the file is.
    assert!(first["resolved"].is_object() && first["resolved"].get("camera.password").is_none());
    assert!(
        first["file"]["path"]
            .as_str()
            .is_some_and(|path| path.ends_with(".json"))
    );
    assert!(first["file"]["version"].is_u64());

    // Two windows that both loaded `first` each save one key: neither undoes the other.
    let (status, theme) = test
        .send(patch(r#"{"set": {"overlays.lane_names": false}}"#))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, saved) = test
        .send(patch(
            r#"{"shortcutsSet": {"save-workspace": "Ctrl+Alt+S", "exit": null}, "reset": ["overlays.object_details"]}"#,
        ))
        .await;
    assert_eq!(status, StatusCode::OK);
    let saved = json(&saved);
    assert_eq!(saved["values"]["overlays.lane_names"], false);
    assert!(
        saved["values"].get("ui.theme").is_none(),
        "a Device value never reaches the server"
    );
    assert_eq!(saved["shortcuts"]["exit"], serde_json::Value::Null);
    assert_eq!(saved["shortcuts"]["save-workspace"], "Ctrl+Alt+S");
    assert!(saved["revision"].as_u64() > json(&theme)["revision"].as_u64());
    let (_, read) = test.send(get_settings_request()).await;
    assert_eq!(json(&read), saved);

    for (body, location) in [
        (r#"{"set": {"camera.protocol": "neon"}}"#, "camera.protocol"),
        (r#"{"set": {"ui.theme": "dark"}}"#, "ui.theme"),
        // A scan range that cannot be scanned is refused here, not at the first scan.
        (r#"{"set": {"scan.range": "10.0.0"}}"#, "scan.range"),
        (
            r#"{"set": {"overlays.lane_names": true}, "shortcutsSet": {"save-workspace": "Ctrl+O"}}"#,
            "shortcuts.save-workspace",
        ),
        (r#"{"set": {"ui.zoom": 2}}"#, "ui.zoom"),
    ] {
        let (status, error) = test.send(patch(body)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
        assert_eq!(json(&error)["location"], location);
    }
    let (_, after) = test.send(get_settings_request()).await;
    assert_eq!(json(&after), saved);
}

#[tokio::test]
async fn catalogs_are_polled_in_the_background_so_a_file_that_appears_is_listed() {
    let folder = tempfile::tempdir().unwrap();
    let catalog_dir = folder.path().join("catalogs");
    std::fs::create_dir(&catalog_dir).unwrap();
    let library = Library::with_folder(catalog_dir.clone());
    let settings = Arc::new(settings::Settings::load(&folder.path().join("s.json")).unwrap());
    let cache = folder.path().join("cache");
    let videos = crate::video_cache::start(&settings, &cache);
    let (_stop, stopping) = watch::channel(false);
    let state = AppState::new(
        settings,
        Policy::Local(sessions::Secret::generate()),
        videos,
        stopping,
        plugins::Plugins::fixed(handlers::Handlers::built_in()),
        &cache,
    )
    .with_catalogs(library.clone());
    let mut changes = library.changes();

    std::fs::write(catalog_dir.join("night.json"), "{}").unwrap();

    tokio::time::timeout(Duration::from_secs(10), changes.changed())
        .await
        .expect("the poller finds the file")
        .unwrap();
    assert!(
        state
            .catalogs
            .documents()
            .iter()
            .any(|info| info.id.to_string() == "user:night.json")
    );
}
