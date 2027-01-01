use super::*;
use crate::{access::Policy, plugins::Plugins};
use api_types::{content::ContentInfo, workspace::ResolutionState};
use axum::{
    Json,
    extract::{Path, State},
};
use handler_api::Settings;
use serde_json::json;
use sessions::CursorOptions;
use sessions::session::Handle;
use std::sync::Arc;
use workspace::{
    ItemId,
    store::{DocCommand, Resolution},
};

fn command(command: serde_json::Value) -> api_types::SessionCommand {
    serde_json::from_value(json!({"type": "content", "command": command})).unwrap()
}

/// A live stream's default name is the host this seat can see, or the fallback if the host is unusable.
#[tokio::test]
async fn a_label_that_repeats_the_default_in_the_sessions_environment_is_stored_empty() {
    let folder = tempfile::tempdir().unwrap();
    let state = app(folder.path());
    let session = state
        .sessions
        .create(CursorOptions::default(), Default::default())
        .unwrap();
    let mut seq = 0;
    let mut send = |wire: serde_json::Value| {
        seq += 1;
        answer(&state, &session, seq, command(wire))
    };
    let add = |host: &str, label: &str| {
        json!({"type": "addItems", "open": false,
            "items": [{"type": "Live", "host": host, "label": label}]})
    };
    let rename =
        |item: &str, label: &str| json!({"type": "renameItem", "item": item, "label": label});

    // Cargo sets both variables. Only the package name expands to a plain host.
    send(add("cam.local", "cam.local")).await;
    send(add("$CARGO_MANIFEST_DIR", "Live stream")).await;
    send(add("$CARGO_PKG_NAME", env!("CARGO_PKG_NAME"))).await;
    let items = items_of(&session);
    assert_eq!(items.len(), 3);
    assert!(items.iter().all(|(_, label)| label.is_empty()));

    let id = &items[2].0;
    send(rename(id, "Live stream")).await;
    assert_eq!(items_of(&session)[2].1, "Live stream");
    send(rename(id, "$CARGO_PKG_NAME")).await;
    assert_eq!(items_of(&session)[2].1, "$CARGO_PKG_NAME");
    send(rename(id, &format!(" {} ", env!("CARGO_PKG_NAME")))).await;
    assert_eq!(items_of(&session)[2].1, "");

    let id = &items[0].0;
    send(rename(id, "Mine")).await;
    assert_eq!(items_of(&session)[0].1, "Mine");
    send(json!({"type": "editItem", "item": id, "new": {
        "type": "Live", "host": "cam.local", "label": "cam.local",
        "overlay": {"mode": "datahub", "handler": "ADF_V1_FRAME", "topic": "t", "channel": 1}}}))
    .await;
    assert_eq!(items_of(&session)[0].1, "");
}

fn app(folder: &std::path::Path) -> AppState {
    let settings = settings::Settings::load(&folder.join("default.json")).unwrap();
    let cache = folder.join("cache");
    let videos = crate::video_cache::start(&settings, &cache);
    let (_stop, stopping) = tokio::sync::watch::channel(false);
    AppState::new(
        Arc::new(settings),
        Policy::Local(sessions::Secret::generate()),
        videos,
        stopping,
        Plugins::fixed(handlers::Handlers::built_in()),
        &cache,
    )
}

fn items_of(handle: &Handle) -> Vec<(String, String)> {
    let doc = handle.state().doc.clone();
    doc.workspace
        .parts()
        .workspace
        .items
        .iter()
        .map(|item| (item.id.to_string(), item.label.clone()))
        .collect()
}

/// A label supplied with a recipe is preserved as written unless it equals the item's default.
#[tokio::test]
async fn adding_a_video_clears_a_default_label() {
    let folder = tempfile::tempdir().unwrap();
    let clip = folder.path().join("clip.mp4");
    std::fs::write(&clip, b"not really a video").unwrap();
    let state = app(folder.path());
    let owner = state
        .sessions
        .create(CursorOptions::default(), Default::default())
        .unwrap();
    let video = json!({"type": "Video", "path": clip.to_str().unwrap()});
    let with_label = |label: &str| {
        let mut video = video.clone();
        video["label"] = json!(label);
        command(json!({"type": "addItems", "open": false, "items": [video]}))
    };
    answer(&state, &owner, 1, with_label("clip.mp4")).await;
    answer(&state, &owner, 2, with_label("Mine")).await;
    let labels: Vec<String> = items_of(&owner).into_iter().map(|(_, l)| l).collect();
    assert_eq!(labels, ["", "Mine"]);
}

fn pair(root: &std::path::Path, name: &str) -> (Settings, std::path::PathBuf) {
    let videos = root.join(name).join("videos");
    let overlays = root.join(name).join("overlays");
    std::fs::create_dir_all(&videos).unwrap();
    std::fs::create_dir_all(&overlays).unwrap();
    let file = overlays.join(format!("{name}.xml"));
    std::fs::write(videos.join(format!("{name}.mp4")), "video").unwrap();
    std::fs::write(&file, "<a/>").unwrap();
    let settings = Settings::from_iter([
        ("videos_dir".into(), json!(videos)),
        ("overlays_dir".into(), json!(overlays)),
        ("handler_type".into(), json!("ONVIF_XML")),
    ]);
    (settings, file)
}

async fn stage(state: &AppState, owner: &Handle, settings: Settings) -> ItemId {
    let request = api_types::handlers::ResolveRequest {
        session: owner.session().to_string(),
        settings,
    };
    let Json(resolved) = crate::routes::resolve::resolve(
        State(state.clone()),
        Path("folder_pair".into()),
        Json(request),
    )
    .await
    .unwrap();
    resolved.item
}

/// The reload offer uses the displayed entry's revision in the owner's session snapshot.
fn entry_revision(owner: &Handle, label: &str) -> Option<u32> {
    use crate::session::project::{ProjectOptions, project};
    let doc = project(&owner.state().doc, ProjectOptions::OWNER);
    let [item] = doc.workspace.items.as_slice() else {
        panic!("one playlist")
    };
    let ResolutionState::Resolved {
        content: ContentInfo::Playlist { entries, .. },
    } = &item.resolution
    else {
        panic!("the playlist should be ready")
    };
    let [entry] = entries.as_slice() else {
        panic!("one displayed entry")
    };
    assert_eq!(entry.label, label);
    item.changes.as_ref()?.entries.get(&entry.id).copied()
}

#[tokio::test]
async fn a_staged_edit_replaces_the_watch_only_if_it_replaces_the_content() {
    let folder = tempfile::tempdir().unwrap();
    let state = app(folder.path());
    let owner = state
        .sessions
        .create(CursorOptions::default(), Default::default())
        .unwrap();
    let (mut settings, overlay) = pair(folder.path(), "original");
    settings.insert("options".into(), json!({}));
    let item = stage(&state, &owner, settings.clone()).await;
    let add = command(json!({"type": "addResolved", "item": item, "label": " Mine "}));
    answer(&state, &owner, 1, add).await;
    assert_eq!(items_of(&owner)[0].1, " Mine ");

    std::fs::write(&overlay, "<changed/>").unwrap();
    state.sessions.check_sources();
    assert_eq!(entry_revision(&owner, "original"), None);
    // The form omits empty options, which intake fills back in. Only the name changed.
    settings.remove("options");
    let ticket = stage(&state, &owner, settings).await;
    let edit = command(
        json!({"type": "editResolved", "item": item, "ticket": ticket, "label": "folder_pair"}),
    );
    answer(&state, &owner, 2, edit).await;
    assert_eq!(items_of(&owner)[0].1, "");
    state.sessions.check_sources();
    assert_eq!(entry_revision(&owner, "original"), Some(1));

    let (replacement, next_file) = pair(folder.path(), "other");
    let ticket = stage(&state, &owner, replacement).await;
    let edit = command(json!({"type": "editResolved", "item": item, "ticket": ticket}));
    answer(&state, &owner, 3, edit).await;
    std::fs::write(&overlay, "<changed-again/>").unwrap();
    state.sessions.check_sources();
    state.sessions.check_sources();
    assert!(owner.state().doc.workspace.changed.is_empty());
    assert_eq!(entry_revision(&owner, "other"), None);
    std::fs::write(next_file, "<new-change/>").unwrap();
    state.sessions.check_sources();
    state.sessions.check_sources();
    assert_eq!(entry_revision(&owner, "other"), Some(1));
}

#[tokio::test]
async fn a_staged_edit_that_conflicts_with_a_derived_lane_leaves_the_open_playlist_intact() {
    let folder = tempfile::tempdir().unwrap();
    let state = app(folder.path());
    let owner = state
        .sessions
        .create(CursorOptions::default(), Default::default())
        .unwrap();
    let (settings, overlay) = pair(folder.path(), "original");
    let item = stage(&state, &owner, settings).await;
    let add = command(json!({"type": "addResolved", "item": item, "label": "Original"}));
    answer(&state, &owner, 1, add).await;
    let lane = workspace::DerivedLane {
        slot: "iou".into(),
        label: "IoU".into(),
        handler: "acme".into(),
        options: Settings::new(),
        lanes: [("in".into(), "overlay".into())].into(),
        video: false,
    };
    owner
        .command(Command::Content(DocCommand::SetDerivedLane {
            item,
            slot: "iou".into(),
            lane: Some(lane),
        }))
        .unwrap();
    let mut states = state.sessions.subscribe(owner.session()).unwrap();
    tokio::time::timeout(
        Duration::from_secs(5),
        states.wait_for(|s| {
            !matches!(
                s.doc.workspace.resolutions[&item],
                Resolution::Pending { .. }
            )
        }),
    )
    .await
    .expect("the derived lane did not finish resolving")
    .unwrap();
    std::fs::write(&overlay, "<changed/>").unwrap();
    state.sessions.check_sources();
    state.sessions.check_sources();
    let before = owner.state();
    let Resolution::Resolved { content, .. } = &before.doc.workspace.resolutions[&item] else {
        panic!("the original playlist should be ready")
    };
    assert_eq!(content.entries()[0].lane_slots(), ["overlay", "iou"]);
    assert_eq!(entry_revision(&owner, "original"), Some(1));
    let (conflict, _) = pair(folder.path(), "IoU");
    let ticket = stage(&state, &owner, conflict).await;
    let edit = command(
        json!({"type": "editResolved", "item": item, "ticket": ticket, "label": "Replacement"}),
    );
    let reply = answer(&state, &owner, 2, edit).await;
    assert!(matches!(
        reply,
        SessionServerMessage::Ack {
            outcome: AckOutcome::Refused {
                code: sessions::session::Refusal::LaneNameConflict
            },
            ..
        }
    ));
    assert_eq!(owner.state().doc.workspace, before.doc.workspace);
    std::fs::write(overlay, "<changed-again/>").unwrap();
    state.sessions.check_sources();
    state.sessions.check_sources();
    assert_eq!(entry_revision(&owner, "original"), Some(2));
}
