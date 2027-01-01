//! The workspace file: what a round trip keeps, and what makes a whole load fail.

use foundation::{BookmarkId, HostPath, ItemId, MediaTime};
use handler_api::Settings;
use scene::matching::{MatchPolicy, Sticky};
use serde_json::{Value, json};
use std::{fs, path::Path};
use workspace::{
    Bookmark, BookmarkKind, BookmarkTarget, DataHubSettings, DerivedLane, KeptTransports,
    LIVE_SLOT, LiveOverlay, LiveRecipe, OverlayRecipe, PlaylistRecipe, Protocol, Recipe, RtspRoute,
    Secret, Source, Unreadable, VideoRecipe, Workspace, WorkspaceItem,
};
use workspace_files::{SUFFIX, load, save};

fn item(label: &str, source: Source) -> WorkspaceItem {
    WorkspaceItem {
        id: ItemId::generate(),
        label: label.into(),
        recipe: Recipe::new(source),
    }
}

fn video(path: &Path, overlay: &Path) -> Source {
    let options: Settings = json!({"unit": "px"}).as_object().cloned().unwrap();
    Source::Video(VideoRecipe {
        video: HostPath::new(path),
        overlays: vec![OverlayRecipe {
            path: HostPath::new(overlay),
            handler: "ONVIF_XML".into(),
            label: "gate.xml".into(),
            slot: "objects".into(),
            options,
        }],
    })
}

fn bookmark(target: BookmarkTarget, note: &str) -> Bookmark {
    Bookmark {
        id: BookmarkId::generate(),
        target,
        frame: 120,
        time: MediaTime::from_us(4_000_000),
        kind: BookmarkKind::Issue,
        note: note.into(),
    }
}

fn target(item: &WorkspaceItem, entry: Option<&str>) -> BookmarkTarget {
    BookmarkTarget {
        item: item.id,
        entry: entry.map(str::to_owned),
    }
}

fn sample(dir: &Path, outside: &Path) -> Workspace {
    let mut inside = item(
        "a.mp4",
        video(&dir.join("clips/a.mp4"), &dir.join("clips/a.xml")),
    );
    let policy = MatchPolicy {
        basis: None,
        ..MatchPolicy::default()
    };
    inside.recipe.lane_matching.insert("objects".into(), policy);
    inside.recipe.derived.push(DerivedLane {
        slot: "iou".into(),
        label: "IoU".into(),
        handler: "acme_iou".into(),
        options: json!({"threshold": 0.5}).as_object().cloned().unwrap(),
        lanes: [("truth".to_owned(), "objects".to_owned())].into(),
        video: true,
    });
    let elsewhere = item("b.mp4", video(outside, outside));
    let playlist = item(
        "MOT17",
        Source::Playlist(PlaylistRecipe {
            resolver: "mot_challenge".into(),
            settings: json!({"folder": "/data/MOT17"})
                .as_object()
                .cloned()
                .unwrap(),
        }),
    );
    let id = ItemId::generate();
    let unknown = WorkspaceItem {
        id,
        label: String::new(),
        recipe: Recipe::new(Source::Unreadable(Unreadable {
            raw: json!({"kind": "live_stream", "id": id.to_string(), "extra": [1, {"z": null}]}),
            reason: String::new(),
        })),
    };
    let bookmarks = vec![
        bookmark(target(&inside, None), "video"),
        bookmark(target(&playlist, Some("MOT17-02")), "entry"),
        bookmark(target(&playlist, Some("removed")), "orphan"),
    ];
    let reviewed = [
        target(&playlist, Some("MOT17-02")),
        target(&inside, None),
        target(&playlist, None),
    ]
    .into_iter()
    .collect();
    Workspace {
        name: Some("Gate review".into()),
        items: vec![inside, elsewhere, playlist, unknown],
        bookmarks,
        reviewed,
        view_state: [(
            "room-viewer".into(),
            [("view".into(), json!("iso")), ("cut".into(), json!(2.1))]
                .into_iter()
                .collect(),
        )]
        .into_iter()
        .collect(),
    }
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn a_workspace_round_trips_with_paths_inside_its_folder_relative() {
    let temp = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let (dir, outside) = (temp.path().join("one"), outside.path().join("b.mp4"));
    fs::create_dir(&dir).unwrap();
    let mut original = sample(&dir, &outside);
    original.items[0].label = "  Gate  ".into();
    original.items[1].label = "   ".into();
    original.items.push(item(
        "",
        Source::Unreadable(Unreadable {
            raw: json!("not an item"),
            reason: String::new(),
        }),
    ));
    let mut live = item(
        "",
        Source::Live(LiveRecipe {
            host: "$AX_DEVIL_TARGET_ADDR".into(),
            username: "root".into(),
            password: Secret::new("$AX_DEVIL_TARGET_PASS"),
            protocol: Protocol::Http,
            port: 8080,
            head: 2,
            rtsp_port: 8554,
            rtsp_route: RtspRoute::WebApi,
            resolution: Some("1280x720".into()),
            url: None,
            overlay: LiveOverlay::Mqtt {
                handler: "ADF_V1_FRAME".into(),
                broker_host: "broker.local".into(),
                broker_port: 1883,
                broker_user: "mqtt".into(),
                broker_pass: Secret::new("$BROKER_PASSWORD"),
                source_key: "com.axis.scene.frame.v1#1".into(),
            },
            extra_overlays: Vec::new(),
            kept: KeptTransports {
                mqtt: None,
                datahub: Some(DataHubSettings {
                    topic: "kept.topic".into(),
                    channel: 3,
                }),
            },
        }),
    );
    live.recipe.lane_matching.insert(
        LIVE_SLOT.into(),
        MatchPolicy {
            sticky: Sticky {
                enabled: false,
                timeout: None,
            },
            ..MatchPolicy::default()
        },
    );
    original.items.push(live);
    // A stream with nothing kept writes no `kept`, as a file from before it was kept has none.
    original.items.push(item(
        "",
        Source::Live(LiveRecipe {
            host: "cam.local".into(),
            username: String::new(),
            password: Secret::new(""),
            protocol: Protocol::Https,
            port: 0,
            head: 9999,
            rtsp_port: 554,
            rtsp_route: RtspRoute::Direct,
            resolution: None,
            url: None,
            overlay: LiveOverlay::None,
            extra_overlays: Vec::new(),
            kept: KeptTransports::default(),
        }),
    ));
    let file = dir.join(format!("ws{SUFFIX}"));
    save(&original, &file).unwrap();

    let json = read_json(&file);
    let live = &json["items"][5];
    assert_eq!(
        (live["kind"].as_str(), live["label"].as_str()),
        (Some("live"), Some(""))
    );
    assert_eq!(
        live["password"], "$AX_DEVIL_TARGET_PASS",
        "a reference is stored as written"
    );
    assert_eq!(live["overlay"]["mode"], "mqtt");
    assert_eq!(
        live["lane_matching"]["live"]["sticky"]["enabled"], false,
        "a live stream keeps its matching under its one slot"
    );
    assert_eq!(
        live["overlay"]["broker_pass"], "$BROKER_PASSWORD",
        "broker references stay unexpanded"
    );
    assert_eq!(live["kept"]["datahub"]["topic"], "kept.topic");
    assert!(json["items"][6].get("kept").is_none());
    // The route is written only when it is not the default, so a file from before it loads as Direct.
    assert_eq!(live["rtsp_route"], "web_api");
    assert!(json["items"][6].get("rtsp_route").is_none());
    assert_eq!(json["version"], 3);
    assert_eq!(json["items"][0]["video"], "clips/a.mp4");
    assert_eq!(json["items"][0]["overlays"][0]["path"], "clips/a.xml");
    assert_eq!(json["items"][0]["derived"][0]["lanes"]["truth"], "objects");
    assert!(
        json["items"][1].get("derived").is_none(),
        "a file without derived lanes loads as none, so none are written"
    );
    assert_eq!(json["items"][1]["video"], outside.to_str().unwrap());
    assert_eq!(json["items"][3], original_raw(&original, 3));
    assert_eq!(json["items"][4], "not an item");
    let reviewed: Vec<Value> = json["reviewed"].as_array().unwrap().clone();
    assert_eq!(reviewed.len(), 3);
    assert!(
        reviewed
            .windows(2)
            .all(|pair| pair[0]["item"].as_str() <= pair[1]["item"].as_str()),
        "reviewed is sorted: {reviewed:?}"
    );

    let mut loaded = load(&file).unwrap();
    // The unreadable payloads round-trip, while their diagnostics are generated on load.
    for item in &mut loaded.items {
        if let Source::Unreadable(unreadable) = &mut item.recipe.source {
            assert!(!unreadable.reason.is_empty());
            unreadable.reason.clear();
        }
    }
    // A non-object item has no id of its own in the file, so it gets a fresh one on each load.
    loaded.items[4].id = original.items[4].id;
    assert_eq!(loaded, original);

    let copy = temp.path().join("two");
    fs::rename(&dir, &copy).unwrap();
    let moved = load(&copy.join(format!("ws{SUFFIX}"))).unwrap();
    let Source::Video(recipe) = &moved.items[0].recipe.source else {
        panic!("a video item stays a video");
    };
    assert_eq!(recipe.video.as_path(), copy.join("clips/a.mp4"));
    let Source::Video(recipe) = &moved.items[1].recipe.source else {
        panic!("a video item stays a video");
    };
    assert_eq!(recipe.video.as_path(), outside);
}

fn original_raw(workspace: &Workspace, index: usize) -> Value {
    match &workspace.items[index].recipe.source {
        Source::Unreadable(unreadable) => unreadable.raw.clone(),
        _ => panic!("not an unreadable item"),
    }
}

#[cfg(unix)]
#[test]
fn saving_through_a_symlink_writes_the_target_and_anchors_to_its_folder() {
    let temp = tempfile::tempdir().unwrap();
    // Reach the folder through a symlinked parent, as macOS temp folders are (`/var` -> `/private/var`).
    let aliases = tempfile::tempdir().unwrap();
    let through = aliases.path().join("alias");
    std::os::unix::fs::symlink(temp.path(), &through).unwrap();
    let (real, links) = (through.join("real"), through.join("links"));
    fs::create_dir_all(&real).unwrap();
    fs::create_dir_all(&links).unwrap();
    let target = real.join(format!("ws{SUFFIX}"));
    let link = links.join(format!("ws{SUFFIX}"));
    fs::write(&target, "").unwrap();
    std::os::unix::fs::symlink(&target, &link).unwrap();

    let workspace = sample(&real, &temp.path().join("b.mp4"));
    save(&workspace, &link).unwrap();

    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert_eq!(read_json(&target)["items"][0]["video"], "clips/a.mp4");
    let loaded = load(&link).unwrap();
    let Source::Video(recipe) = &loaded.items[0].recipe.source else {
        panic!("a video item stays a video");
    };
    let anchor = fs::canonicalize(&real).unwrap();
    assert_eq!(recipe.video.as_path(), anchor.join("clips/a.mp4"));

    // A plain file reached through the alias stores the same relative path.
    let plain = real.join(format!("plain{SUFFIX}"));
    save(&workspace, &plain).unwrap();
    assert_eq!(read_json(&plain)["items"][0]["video"], "clips/a.mp4");

    // A link as the video keeps its own name, so repointing it later still works.
    fs::create_dir_all(real.join("clips")).unwrap();
    fs::write(real.join("clips/v3.mp4"), "").unwrap();
    std::os::unix::fs::symlink("v3.mp4", real.join("clips/latest.mp4")).unwrap();
    let latest = item(
        "latest",
        video(&real.join("clips/latest.mp4"), &real.join("clips/a.xml")),
    );
    let workspace = Workspace {
        items: vec![latest],
        ..Workspace::default()
    };
    save(&workspace, &plain).unwrap();
    assert_eq!(read_json(&plain)["items"][0]["video"], "clips/latest.mp4");
    let Source::Video(recipe) = &load(&plain).unwrap().items[0].recipe.source else {
        panic!("a video item stays a video");
    };
    assert_eq!(recipe.video.as_path(), real.join("clips/latest.mp4"));
}

#[test]
fn an_item_with_a_setting_the_format_does_not_know_is_kept_as_it_was() {
    let dir = tempfile::tempdir().unwrap();
    let item = |key: &str, matching: Value| {
        json!({"kind": "playlist", "id": ItemId::generate().to_string(), "label": key,
               "resolver": "r", "lane_matching": matching})
    };
    let slot = |extra: Value| {
        let mut policy =
            json!({"tolerance": "Exact", "sticky": {"enabled": false, "timeout": null}});
        policy
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        json!({"slot": policy})
    };
    let mut newer_sticky = slot(json!({}));
    newer_sticky["slot"]["sticky"]["newer"] = json!(1);
    let items = vec![
        item("plain", slot(json!({}))),
        item("policy", slot(json!({"newer": true}))),
        item("sticky", newer_sticky),
    ];
    let file = dir.path().join(format!("ws{SUFFIX}"));
    fs::write(
        &file,
        json!({"version": 3, "name": null, "items": items}).to_string(),
    )
    .unwrap();

    let loaded = load(&file).unwrap();
    let readable = |i: usize| !matches!(loaded.items[i].recipe.source, Source::Unreadable(_));
    assert_eq!(
        [readable(0), readable(1), readable(2)],
        [true, false, false]
    );
    for i in [1, 2] {
        let Source::Unreadable(unreadable) = &loaded.items[i].recipe.source else {
            unreachable!();
        };
        assert!(
            unreadable.reason.contains("does not know"),
            "{}",
            unreadable.reason
        );
    }
    save(&loaded, &file).unwrap();
    assert_eq!(read_json(&file)["items"][1], items[1]);
    assert_eq!(read_json(&file)["items"][2], items[2]);
}

#[test]
fn an_unreadable_item_without_a_label_is_named_by_its_kind_else_generically() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(format!("ws{SUFFIX}"));
    let items = json!([
        {"kind": "hologram", "id": ItemId::generate().to_string(), "label": ""},
        {"kind": "hologram", "id": ItemId::generate().to_string()},
        {"kind": "hologram", "id": ItemId::generate().to_string(), "label": "Mine"},
        {"id": ItemId::generate().to_string(), "label": ""},
    ]);
    fs::write(
        &file,
        json!({"version": 3, "name": null, "items": items}).to_string(),
    )
    .unwrap();

    let names: Vec<_> = load(&file)
        .unwrap()
        .items
        .iter()
        .map(WorkspaceItem::display_name)
        .collect();
    assert_eq!(names, ["hologram", "hologram", "Mine", "Unreadable item"]);
}

#[test]
fn an_unreadable_item_with_any_text_id_keeps_its_bookmarks_and_reviewed_marks() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(format!("legacy{SUFFIX}"));
    let old = json!({"kind": "video", "id": "legacy-1", "label": "Old", "video": 7});
    let video = json!({"kind": "video", "id": "legacy-1", "label": "dup", "video": "a.mp4"});
    let document = |items: Value| {
        json!({
            "version": 3, "name": "Legacy", "items": items,
            "bookmarks": [bookmark_json("legacy-1", json!({}))],
            "reviewed": [{"item": "legacy-1", "entry": "e"}],
        })
        .to_string()
    };
    fs::write(&file, document(json!([old]))).unwrap();

    let loaded = load(&file).unwrap();
    assert_eq!(loaded.bookmarks[0].target.item, loaded.items[0].id);
    assert_eq!(loaded.reviewed.len(), 1);
    save(&loaded, &file).unwrap();
    let saved = read_json(&file);
    assert_eq!(saved["items"][0], old);
    assert_eq!(saved["bookmarks"][0]["item"], "legacy-1");
    assert_eq!(saved["reviewed"][0]["item"], "legacy-1");
    load(&file).unwrap();

    fs::write(&file, document(json!([old, video]))).unwrap();
    assert!(load(&file).is_err(), "two items with one id text");
}

fn bookmark_json(item: &str, extra: Value) -> Value {
    let mut value = json!({
        "id": BookmarkId::generate().to_string(), "item": item, "frame": 1, "time_us": 0,
    });
    value
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    value
}

#[test]
fn a_file_the_format_forbids_fails_the_whole_load_naming_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(format!("bad{SUFFIX}"));
    let item = ItemId::generate().to_string();
    let playlist = json!({"kind": "playlist", "id": item, "label": "p", "resolver": "r"});
    let document = |extra: Value| {
        let mut document = json!({"version": 3, "name": null, "items": [playlist]});
        document
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        document.to_string()
    };
    let other = ItemId::generate().to_string();
    let texts = [
        r#"{"version": 2, "name": null, "items": []}"#.to_owned(),
        r#"{"version": 4, "name": null, "items": []}"#.to_owned(),
        r#"{"version": "3", "name": null, "items": []}"#.to_owned(),
        r#"{"version": 3.0, "name": null, "items": []}"#.to_owned(),
        r#"{"version": true, "name": null, "items": []}"#.to_owned(),
        r#"{"items": []}"#.to_owned(),
        r#"{"version": 3, "items": []}"#.to_owned(),
        r#"{"version": 3, "name": 7, "items": []}"#.to_owned(),
        r#"{"version": 3, "name": null}"#.to_owned(),
        r#"{"version": 3, "name": null, "items": {}}"#.to_owned(),
        r#"{"version": 3, "name": null, "items": [], "x": NaN}"#.to_owned(),
        document(json!({"items": [playlist, playlist]})),
        document(json!({"bookmarks": [
            bookmark_json(&item, json!({"id": item})),
            bookmark_json(&item, json!({"id": item})),
        ]})),
        document(json!({"bookmarks": [bookmark_json(&other, json!({}))]})),
        document(json!({"reviewed": [{"item": other}]})),
        document(json!({"bookmarks": [bookmark_json(&item, json!({"time_us": -1}))]})),
        document(json!({"bookmarks": [bookmark_json(&item, json!({"kind": "praise"}))]})),
    ];
    for text in texts {
        fs::write(&file, &text).unwrap();
        let error = load(&file).unwrap_err();
        assert!(
            error.reason.contains(&format!("bad{SUFFIX}")),
            "{text}: {}",
            error.reason
        );
    }
    fs::write(
        &file,
        document(json!({"bookmarks": [bookmark_json(&item, json!({}))]})),
    )
    .unwrap();
    load(&file).unwrap();
}
