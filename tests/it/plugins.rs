//! Installed plugins end to end: the command line installs, lists and checks them, and a lane over a video reads
//! the plugin's samples to the end. The Python plugin needs `python3`; without it that test says so and
//! passes, unless `AX_DEVIL_REQUIRE_PYTHON` is set (CI sets it).
#![allow(clippy::print_stderr)] // the skip message is the test's only way to speak

use crate::common;

use api_types::playback::{
    ClientMessage, Direction, FRAME_MAP_NONE, IngestWire, LanePolicyWire, LaneStatusWire,
    MATCH_EXACT, ServerMessage, StickyWire,
};
use ax_devil::plugins::Plugins;
use common::{Backend, Event, fixture};
use foundation::{CancelToken, ErrorCode};
use handler_api::{LaneSource, OverlayRef};
use handlers::Handlers;
use plugins::{Registry, Reserved};
use scene::MatchBasis;
use scene_store::{TrackRead, TrackRegistry};
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};

/// A backend over the plugins the registry at `registry` lists.
pub(crate) async fn started(plugins: &Arc<Plugins>) -> Backend {
    Backend::start_with(false, Arc::clone(plugins), |_| {}).await
}

pub(crate) fn plugin(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/plugins")
        .join(name)
}

pub(crate) fn python_available() -> bool {
    let found = Command::new("python3")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !found {
        assert!(
            std::env::var_os("AX_DEVIL_REQUIRE_PYTHON").is_none(),
            "python3 is required (AX_DEVIL_REQUIRE_PYTHON is set) but was not found on PATH"
        );
        eprintln!(
            "skipped: python3 is not on PATH; set AX_DEVIL_REQUIRE_PYTHON to make that a failure"
        );
    }
    found
}

/// `ax-devil` with every user folder inside `home`, so the real registry and settings are never touched.
fn ax_devil(home: &Path, args: &[&std::ffi::OsStr]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_ax-devil"))
        .args(args)
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_STATE_HOME", home.join("state"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("XDG_DATA_HOME", home.join("data"))
        .output()
        .unwrap()
}

/// Installs the fixture plugin `name` into the registry under `home` without the command line.
pub(crate) fn install(home: &Path, name: &str) -> PathBuf {
    let file = home.join("data/ax-devil/plugins.json");
    let mut registry = Registry::read(&file).unwrap();
    registry
        .install(&plugin(name), &Reserved::default())
        .unwrap();
    registry.save().unwrap();
    file
}

#[test]
fn list_handlers_and_plugins_list_do_not_read_a_broken_config_file() {
    let home = tempfile::tempdir().unwrap();
    let broken = home.path().join("broken.json");
    std::fs::write(&broken, "{ not json").unwrap();
    let commands: [&[&str]; 2] = [&["list-handlers"], &["plugins", "list"]];
    for command in commands {
        let mut args: Vec<&std::ffi::OsStr> = vec!["--config".as_ref(), broken.as_ref()];
        args.extend(command.iter().map(std::ffi::OsStr::new));
        let output = ax_devil(home.path(), &args);
        assert!(
            output.status.success(),
            "{command:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn the_command_line_installs_lists_and_checks_a_plugin_and_fails_a_check_that_proves_nothing() {
    if !python_available() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&std::ffi::OsStr]| ax_devil(home.path(), args);
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    let tracks = plugin("python-tracks");
    let sample = tracks.join("sample.tracks.csv");
    let empty = home.path().join("empty.tracks.csv");
    std::fs::write(&empty, "").unwrap();

    let installed = run(&["plugins".as_ref(), "install".as_ref(), tracks.as_ref()]);
    assert!(installed.status.success(), "{}", text(&installed.stderr));
    let listed = run(&["list-handlers".as_ref()]);
    assert!(text(&listed.stdout).contains("python-tracks"));
    assert!(text(&run(&["plugins".as_ref(), "list".as_ref()]).stdout).contains("python-tracks"));

    let checked = run(&[
        "plugins".as_ref(),
        "check".as_ref(),
        "python-tracks".as_ref(),
        sample.as_ref(),
        "--option".as_ref(),
        "camera=rear".as_ref(),
    ]);
    assert!(checked.status.success(), "{}", text(&checked.stderr));
    assert!(
        text(&checked.stdout).contains("4 samples"),
        "{}",
        text(&checked.stdout)
    );
    for (id, file) in [("python-tracks", &empty), ("no-such-plugin", &sample)] {
        let failed = run(&[
            "plugins".as_ref(),
            "check".as_ref(),
            id.as_ref(),
            file.as_ref(),
        ]);
        assert_eq!(failed.status.code(), Some(1), "{id}");
    }

    let removed = run(&[
        "plugins".as_ref(),
        "remove".as_ref(),
        "python-tracks".as_ref(),
    ]);
    assert!(removed.status.success());
    assert!(!text(&run(&["list-handlers".as_ref()]).stdout).contains("python-tracks"));
}

#[tokio::test]
async fn a_lane_over_a_plugins_file_gets_its_samples_and_ends_complete() {
    if !python_available() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let registry = install(home.path(), "python-tracks");
    let backend = started(&Plugins::new(Ok(registry), Handlers::built_in())).await;
    let added = backend
        .add_with_overlays(
            &fixture("cfr_h264_gop10_bf2.mp4"),
            &[plugin("python-tracks/sample.tracks.csv")],
        )
        .await;
    let mut viewer = backend.viewer().await;
    viewer.open(&added.ticket(), None).await;
    viewer.opened().await;

    let (samples, ingest) = loop {
        match viewer.next().await {
            Event::Message(ServerMessage::LaneStatus {
                lane: 0,
                status:
                    LaneStatusWire::Ready {
                        samples, ingest, ..
                    },
            }) if ingest != IngestWire::Reading => break (samples, ingest),
            Event::Message(ServerMessage::LaneStatus {
                status: LaneStatusWire::Failed(error),
                ..
            }) => panic!("the lane failed: {error:?}"),
            _ => {}
        }
    };

    assert_eq!(ingest, IngestWire::Complete);
    assert_eq!(samples, 4);
}

#[test]
fn a_plugin_that_writes_out_of_order_has_its_samples_sorted_and_the_replaced_one_dropped() {
    let home = tempfile::tempdir().unwrap();
    let registry = install(home.path(), "shell-times");
    let plugins = Plugins::new(Ok(registry), Handlers::built_in());
    let overlay = OverlayRef {
        label: "times".into(),
        slot: "times".into(),
        source: LaneSource::File(plugin("shell-times/sample.times.txt")),
        handler: "shell-times".into(),
        options: Default::default(),
        metadata: Default::default(),
    };

    let track = TrackRegistry::new(plugins.set().decoder_lookup(), None)
        .open(&overlay, &CancelToken::new())
        .unwrap();
    let snapshot = loop {
        let snapshot = track.snapshot();
        if snapshot.ingest != scene_store::Ingest::Reading {
            break snapshot;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };

    assert_eq!(snapshot.ingest, scene_store::Ingest::Complete);
    assert_eq!(snapshot.keys.len(), 5);
    let ids = |index: usize| -> Vec<String> {
        let scene = track.scene_in(&snapshot, index).unwrap();
        scene
            .entities()
            .iter()
            .map(|entity| entity.id().as_str().to_owned())
            .collect()
    };
    let starts: Vec<_> = (0..5)
        .map(|index| track.scene_in(&snapshot, index).unwrap().time().start())
        .collect();
    assert!(
        starts.windows(2).all(|pair| pair[0] < pair[1]),
        "{starts:?}"
    );
    // The key at 100 ms held object 1 until the replace dropped it for object 4.
    assert_eq!(ids(1), ["4"]);
}

#[test]
fn a_records_plugin_reads_a_file_line_by_line_and_a_bad_line_costs_one_record() {
    let home = tempfile::tempdir().unwrap();
    let registry = install(home.path(), "shell-records");
    let plugins = Plugins::new(Ok(registry), Handlers::built_in());
    let overlay = OverlayRef {
        label: "records".into(),
        slot: "records".into(),
        source: LaneSource::File(plugin("shell-records/sample.records.txt")),
        handler: "shell-records".into(),
        options: Default::default(),
        metadata: Default::default(),
    };

    let track = TrackRegistry::new(plugins.set().decoder_lookup(), None)
        .open(&overlay, &CancelToken::new())
        .unwrap();
    let snapshot = loop {
        let snapshot = track.snapshot();
        if snapshot.ingest != scene_store::Ingest::Reading {
            break snapshot;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };

    assert_eq!(snapshot.ingest, scene_store::Ingest::Complete);
    assert_eq!(snapshot.keys.len(), 3);
}

#[tokio::test]
async fn the_plugins_route_lists_the_plugins_that_loaded_and_the_one_that_did_not() {
    let home = tempfile::tempdir().unwrap();
    let registry = install(home.path(), "python-runs");
    let gone = home.path().join("gone/ax-devil-plugin.json");
    let text = std::fs::read_to_string(&registry).unwrap();
    let mut document: serde_json::Value = serde_json::from_str(&text).unwrap();
    document["plugins"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({ "manifest": gone }));
    std::fs::write(&registry, document.to_string()).unwrap();
    let backend = started(&Plugins::new(Ok(registry), Handlers::built_in())).await;

    let plugins = get(&backend, "/api/plugins").await;
    let [mot, .., loaded, failed] = &plugins["plugins"].as_array().unwrap()[..] else {
        panic!("{plugins}");
    };
    assert_eq!(mot["source"]["kind"], "built_in");
    assert_eq!(loaded["source"]["kind"], "installed");
    assert_eq!(loaded["status"]["state"], "loaded");
    assert_eq!(loaded["status"]["id"], "python-runs");
    assert_eq!(loaded["status"]["rows"][0]["kind"], "playlist_resolver");
    assert_eq!(failed["status"]["state"], "failed");
    let reason = failed["status"]["reason"].as_str().unwrap();
    assert!(reason.starts_with("Cannot read"), "{reason}");
    assert!(reason.contains("gone"), "{reason}");
}

/// Not a test: the process `an_install_while_another_process...` starts, this binary run again, to hold the lock.
/// It says it holds the lock by creating `lock-held` beside the registry, then waits for its input to close.
#[test]
#[ignore = "started by an_install_while_another_process_changes_the_registry_fails_at_once_and_loses_nothing"]
fn hold_the_registry_lock() {
    let Some(registry) = std::env::var_os("AX_DEVIL_HOLD_LOCK") else {
        return;
    };
    let registry = PathBuf::from(registry);
    let _lock = Registry::try_lock(&registry).unwrap();
    std::fs::write(registry.with_file_name("lock-held"), "").unwrap();
    std::io::stdin().read_to_end(&mut Vec::new()).unwrap();
}

#[test]
fn an_install_while_another_process_changes_the_registry_fails_at_once_and_loses_nothing() {
    let home = tempfile::tempdir().unwrap();
    let file = install(home.path(), "python-runs");
    let before = std::fs::read_to_string(&file).unwrap();
    let plugins = Plugins::new(Ok(file.clone()), Handlers::built_in());
    // Another ax-devil process in the middle of its own change holds the lock until its input closes.
    let mut other = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "plugins::hold_the_registry_lock"])
        .env("AX_DEVIL_HOLD_LOCK", &file)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !file.with_file_name("lock-held").exists() {
        assert!(
            other.try_wait().unwrap().is_none() && Instant::now() < deadline,
            "the second process did not take the registry lock"
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    let Err(error) = plugins.install(&plugin("python-tracks")) else {
        panic!("the install went ahead while the registry was locked");
    };

    assert_eq!(error.reason, "Another plugin installation is running");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
    drop(other.stdin.take());
    other.wait().unwrap();
    plugins.install(&plugin("python-tracks")).unwrap();
    assert_eq!(Registry::read(&file).unwrap().manifests().len(), 2);
}

#[tokio::test]
async fn a_plugin_installed_while_the_app_runs_is_used_and_one_removed_ends_only_new_opens() {
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join("data/ax-devil/plugins.json");
    let plugins = Plugins::new(Ok(file.clone()), Handlers::built_in());
    let backend = started(&plugins).await;
    let decoders = |handlers: serde_json::Value| -> Vec<String> {
        let ids = handlers["decoders"].as_array().unwrap().iter();
        ids.map(|decoder| decoder["handler"].as_str().unwrap().to_owned())
            .collect()
    };
    assert!(!decoders(get(&backend, "/api/handlers").await).contains(&"shell-times".into()));

    // Another process installs it, as the command line does; the app notices on its next look.
    install(home.path(), "shell-times");
    assert!(plugins.refresh());
    assert!(decoders(get(&backend, "/api/handlers").await).contains(&"shell-times".into()));

    // `.txt` is also a MOT file, so the plugin is named.
    let overlays = [workspace::intake::NewOverlay {
        path: plugin("shell-times/sample.times.txt"),
        handler: Some("shell-times".into()),
        label: None,
        options: Default::default(),
    }];
    let video = fixture("cfr_h264_gop10_bf2.mp4");
    let added = backend
        .add_item(workspace::intake::video(&video, &overlays, &plugins.handlers()).unwrap())
        .await;
    let mut viewer = backend.viewer().await;
    viewer.open(&added.ticket(), None).await;
    viewer.opened().await;
    let mut registry = Registry::read(&file).unwrap();
    assert_eq!(registry.remove("shell-times"), Ok(true));
    registry.save().unwrap();
    assert!(plugins.refresh());
    let ingest = loop {
        match viewer.next().await {
            Event::Message(ServerMessage::LaneStatus {
                status: LaneStatusWire::Ready { ingest, .. },
                ..
            }) if ingest != IngestWire::Reading => break ingest,
            _ => {}
        }
    };
    assert_eq!(ingest, IngestWire::Complete);

    let refused = workspace::intake::video(&video, &overlays, &plugins.handlers());
    assert_eq!(refused.unwrap_err().code, ErrorCode::UnknownHandler);

    // A manifest edited before its script is copied fails to load; the script appearing brings the plugin back
    // without touching the manifest again.
    let folder = home.path().join("shell-times");
    std::fs::create_dir(&folder).unwrap();
    for name in ["ax-devil-plugin.json", "convert.sh"] {
        std::fs::copy(plugin("shell-times").join(name), folder.join(name)).unwrap();
    }
    let mut registry = Registry::read(&file).unwrap();
    registry.install(&folder, &Reserved::default()).unwrap();
    registry.save().unwrap();
    assert!(plugins.refresh());
    let script = std::fs::read(folder.join("convert.sh")).unwrap();
    std::fs::remove_file(folder.join("convert.sh")).unwrap();
    let manifest = folder.join("ax-devil-plugin.json");
    let edited = std::fs::read_to_string(&manifest)
        .unwrap()
        .replace("1.0.0", "1.0.1");
    std::fs::write(&manifest, edited).unwrap();
    let failed = |plugins: &Plugins| {
        let info = plugins.info();
        matches!(
            info.plugins.last().map(|plugin| &plugin.status),
            Some(api_types::handlers::PluginStatus::Failed { .. })
        )
    };
    assert!(plugins.refresh() && failed(&plugins));
    assert!(
        !plugins.refresh(),
        "a plugin that stays failed is not reloaded again"
    );
    std::fs::write(folder.join("convert.sh"), script).unwrap();
    // Retries back off, but never past 30 looks.
    assert!((0..30).any(|_| plugins.refresh()) && !failed(&plugins));
}

/// The JSON body of a GET to the local backend.
async fn get(backend: &Backend, path: &str) -> serde_json::Value {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut socket = tokio::net::TcpStream::connect(backend.address)
        .await
        .unwrap();
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        backend.address,
        crate::common::LOCAL_KEY
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).await.unwrap();
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    let (_, body) = response.split_once("\r\n\r\n").unwrap();
    serde_json::from_str(body).unwrap_or_else(|error| panic!("{error}: {body}"))
}

#[tokio::test]
async fn a_lane_over_a_plugin_that_defaults_to_time_is_matched_by_time_without_being_told() {
    let home = tempfile::tempdir().unwrap();
    let registry = install(home.path(), "shell-times");
    let plugins = Plugins::new(Ok(registry), Handlers::built_in());
    let backend = started(&plugins).await;
    // `.txt` is also a MOT file, so the plugin is named.
    let overlays = [workspace::intake::NewOverlay {
        path: plugin("shell-times/sample.times.txt"),
        handler: Some("shell-times".into()),
        label: None,
        options: Default::default(),
    }];
    let item = workspace::intake::video(
        &fixture("cfr_h264_gop10_bf2.mp4"),
        &overlays,
        &plugins.handlers(),
    )
    .unwrap();
    let added = backend.add_item(item).await;
    let mut viewer = backend.viewer().await;
    viewer.open(&added.ticket(), None).await;
    viewer.opened().await;
    viewer.want(0, 5, 0, Direction::Forward).await;
    viewer
        .send(&ClientMessage::LanePolicy {
            lane: 0,
            revision: 1,
            policy: LanePolicyWire {
                basis: None,
                tolerance_ms: Some(10),
                sticky: StickyWire {
                    enabled: false,
                    timeout_ms: None,
                },
            },
            subscribed: true,
        })
        .await;

    // The records are at 0, 100, 200, 300 and 400 ms: by time, frame 3 (100 ms) shows the second and frame 1 none;
    // by frame number, frame 1 would show the second.
    let (mut bases, mut cells) = (None, std::collections::BTreeMap::new());
    while cells.len() < 6 {
        match viewer.next().await {
            Event::Message(ServerMessage::LaneStatus {
                status:
                    LaneStatusWire::Ready {
                        bases: offered,
                        default_basis,
                        ..
                    },
                ..
            }) => bases = Some((offered, default_basis)),
            Event::Map(map) => {
                for (k, cell) in map.samples.iter().enumerate() {
                    cells.insert(map.first + k as u64, (*cell, map.kinds[k]));
                }
            }
            _ => {}
        }
    }
    assert_eq!(
        bases,
        Some((vec![MatchBasis::Time, MatchBasis::Frame], MatchBasis::Time))
    );
    assert_eq!(cells[&1].0, FRAME_MAP_NONE);
    assert_eq!(cells[&3], (1, MATCH_EXACT));
}
