//! While a viewer plays one playlist entry, the next entry's index and overlay are prepared on request.

use crate::common::{Backend, Event, WAIT, fixture, mot_options};
use api_types::playback::{ClientMessage, ServerMessage};
use serde_json::json;
use std::{fs, time::Duration};

/// The files in `folder` of the cache with this extension.
fn cached(backend: &Backend, folder: &str, extension: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(backend.folder.path().join("cache").join(folder)) else {
        return Vec::new();
    };
    entries
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(extension))
        .collect()
}

#[tokio::test]
async fn enabling_preparation_builds_the_entry_already_requested_over_the_socket() {
    let backend = Backend::start().await;
    let (videos, overlays) = (
        backend.folder.path().join("videos"),
        backend.folder.path().join("overlays"),
    );
    fs::create_dir_all(&videos).unwrap();
    fs::create_dir_all(&overlays).unwrap();
    for name in ["a", "b"] {
        fs::copy(
            fixture("cfr_h264_gop10_bf2.mp4"),
            videos.join(format!("{name}.mp4")),
        )
        .unwrap();
        fs::write(
            overlays.join(format!("{name}.txt")),
            "1,1,10,10,20,20,1,1,1\n",
        )
        .unwrap();
    }
    let settings = json!({
        "videos_dir": videos,
        "overlays_dir": overlays,
        "handler_type": "MOT_FILE",
        "options": mot_options((1920, 1080)),
    });
    let playlist = backend
        .add_playlist("folder_pair", settings.as_object().unwrap().clone())
        .await;
    let entries = playlist.content.entries();
    let mut viewer = backend.viewer().await;
    viewer
        .open(&playlist.ticket_for(&entries[0].id), None)
        .await;
    viewer.opened().await;

    viewer
        .send(&ClientMessage::Prepare {
            entry: Some(entries[1].id.as_str().to_owned()),
            lanes: vec!["b".into()],
        })
        .await;
    // The reply to a later command puts the setting change after the server heard Prepare.
    viewer
        .send(&ClientMessage::Catalog {
            id: "built-in:standard".into(),
            replace: None,
        })
        .await;
    loop {
        match viewer.next().await {
            Event::Message(ServerMessage::Catalog { .. }) => break,
            Event::Closed => panic!("the socket closed before the catalog reply"),
            _ => {}
        }
    }
    backend
        .state
        .settings
        .update("playback.prepare_next_video", |_| Some(true.into()))
        .unwrap();
    tokio::time::timeout(WAIT, async {
        while cached(&backend, "frame-index", ".axidx").len() < 2
            || cached(&backend, "scenes", ".axscene").len() < 2
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the next entry's index and overlay artifact are built");
    let indexes = cached(&backend, "frame-index", ".axidx");
    assert!(
        indexes.iter().any(|name| name.starts_with("b.mp4-")),
        "{indexes:?}"
    );
}
