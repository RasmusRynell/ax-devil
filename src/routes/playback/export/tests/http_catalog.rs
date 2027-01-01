//! Which exact documents the playback feed can freeze for export after an HTTP reload and coalesced edits.
use super::super::CatalogFeed;
use crate::test_support::TestApp;
use api_types::Audience;
use axum::{
    body::Body,
    extract::ws::Message,
    http::{Request as HttpRequest, StatusCode},
};
use catalogs::CatalogId;
use serde_json::{Value, json};
use sessions::SessionId;
use std::{collections::BTreeMap, fs, path::Path};

async fn document(feed: &mut CatalogFeed) -> Value {
    loop {
        let outgoing = tokio::time::timeout(std::time::Duration::from_secs(2), feed.next())
            .await
            .unwrap();
        let Message::Text(text) = outgoing.message else {
            panic!("a JSON reply")
        };
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        if value["type"] == "Catalog" {
            return value;
        }
    }
}

#[tokio::test]
async fn http_validation_cannot_draw_a_revision_skipped_by_the_feed_frontend_fixture() {
    let app = TestApp::with_catalog_folder();
    let path = app._folder.path().join("catalogs/export.json");
    let original =
        r#"{"schema":4,"name":"Original","description":"","vars":{},"rules":[],"layers":[]}"#;
    fs::write(&path, original).unwrap();
    let id = CatalogId::User("export.json".into());
    app.catalogs().reread(&id);
    let mut feed = CatalogFeed::new(app.catalogs(), Audience::HOST, SessionId::generate());
    feed.ask(id.to_string(), None);
    let initial = document(&mut feed).await;
    // Do not poll the feed between the edits: the watch channel coalesces them.
    let mut changed: Value = serde_json::from_str(original).unwrap();
    changed["name"] = "HTTP only".into();
    fs::write(&path, changed.to_string()).unwrap();
    let (status, bytes) = app
        .send(
            HttpRequest::post("/api/catalogs/reload")
                .header("content-type", "application/json")
                .body(Body::from(json!({"id": id.to_string()}).to_string()))
                .unwrap(),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let http: Value = serde_json::from_slice(&bytes).unwrap();
    // The library can serve JSON that the frontend compiler rejects. The watch channel coalesces to this edit.
    fs::write(&path, r#"{"schema":4,"name":"Broken","layers":null}"#).unwrap();
    app.catalogs().reread(&id);
    let broken = document(&mut feed).await;
    let revisions = [&initial, &http, &broken].map(|v| v["revision"].as_u64().unwrap() as u32);
    assert!(revisions[0] < revisions[1] && revisions[1] < revisions[2]);
    let mut retained = Vec::new();
    for (at, (revision, reply)) in revisions
        .into_iter()
        .zip([&initial, &http, &broken])
        .enumerate()
    {
        let text = feed.kept(&id.to_string(), revision);
        if at == 1 {
            assert!(
                text.is_none(),
                "an HTTP-only document never reached the viewer"
            );
        } else {
            assert_eq!(text.as_deref(), reply["document"].as_str());
            retained.push(at + 1);
        }
    }

    // After 16 different bad saves there is no longer room for the original drawing.
    let mut expired = Value::Null;
    for edit in 2..=16 {
        fs::write(
            &path,
            format!(r#"{{"schema":4,"name":"Broken {edit}","layers":null}}"#),
        )
        .unwrap();
        app.catalogs().reread(&id);
        expired = document(&mut feed).await;
    }
    assert_eq!(
        expired["evicted"],
        json!({ "id": id.to_string(), "revision": revisions[0] })
    );
    assert!(feed.kept(&id.to_string(), revisions[0]).is_none());

    // Canonicalize the process-wide clock without changing the order or the identity of the evicted revision.
    let mut recorded = json!({"initial": initial, "http": http, "broken": broken, "retained": retained, "expired": expired});
    for (key, revision) in [("initial", 1), ("http", 2), ("broken", 3), ("expired", 18)] {
        recorded[key]["revision"] = revision.into();
    }
    recorded["expired"]["evicted"]["revision"] = 1.into();
    crate::test_support::fixtures::check(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures"),
        "catalog-export",
        &BTreeMap::from([(
            "http-feed.json".into(),
            format!("{}\n", serde_json::to_string_pretty(&recorded).unwrap()),
        )]),
    );
}
