//! Sample Item encoding and the costs of opening, sharing and querying one dense track.
//!
//! Run with `cargo bench -p overlays`. It times `Track::item`'s work, `encode_sample_item`, on a Scene read from a
//! real MOT track (the first, cold call also reads the artifact and is reported apart), so the numbers are what a
//! source thread spends per sample and what the wire carries per object.
// A bench reports its numbers on stdout.
#![allow(clippy::print_stdout)]

use std::{
    fmt::Write as _,
    hint::black_box,
    sync::{Arc, Barrier, Weak},
    thread,
    time::{Duration, Instant},
};

use foundation::{CancelToken, MediaTime, Timeline};
use handler_api::{LaneSource, OverlayRef};
use handlers::Handlers;
use overlays::{LaneStatus, OverlayEvent, OverlayService};
use scene::{matching::MatchPolicy, serial::columns::encode_sample_item};
use scene_store::{Admission, Ingest, Placement, Query, Sort, SortKey, TrackRead, TrackRegistry};

const SIZES: [usize; 4] = [1, 100, 1000, 5000];
const RUNS: usize = 100;

fn main() {
    let dir = tempfile::tempdir().expect("temp dir");
    let registry = TrackRegistry::new(Handlers::built_in().decoder_lookup(), None);
    println!("{RUNS} runs, median per item");
    for objects in SIZES {
        let path = dir.path().join(format!("det-{objects}.txt"));
        let mut text = String::new();
        for id in 0..objects {
            let (column, row) = (id % 50, id / 50);
            let _ = writeln!(
                text,
                "1,{id},{},{},24,60,0.{},-1,-1,-1",
                20 + column * 37,
                20 + row * 80,
                50 + id % 50,
            );
        }
        std::fs::write(&path, text).expect("write det.txt");
        let overlay = mot(path);
        let track = registry
            .open(&overlay, &CancelToken::new())
            .expect("the MOT file opens");
        let cold = Instant::now();
        let scene = black_box(track.scene(0)).expect("the Scene reads");
        let cold = cold.elapsed();
        let encode = || encode_sample_item(&scene, track.filter());
        let bytes = black_box(encode()).expect("encodes").len();
        let mut times: Vec<Duration> = (0..RUNS)
            .map(|_| {
                let start = Instant::now();
                let _ = black_box(encode());
                start.elapsed()
            })
            .collect();
        times.sort();
        let median = times[RUNS / 2];
        println!(
            "{objects} objects: read {cold:?}, encode {median:?} ({:.0} ns/object), {bytes} bytes ({:.1} bytes/object)",
            median.as_nanos() as f64 / objects as f64,
            bytes as f64 / objects as f64,
        );
    }
    dense_track(registry, dir.path().join("dense.txt"));
}

fn mot(path: std::path::PathBuf) -> OverlayRef {
    OverlayRef {
        label: "det".into(),
        slot: "det".into(),
        source: LaneSource::File(path),
        handler: "MOT_FILE".into(),
        options: serde_json::Map::from_iter([
            ("width".to_owned(), 1920.into()),
            ("height".to_owned(), 1080.into()),
        ]),
        metadata: Default::default(),
    }
}

fn dense_track(registry: TrackRegistry, path: std::path::PathBuf) {
    let mut text = String::new();
    for id in 1..=200_000 {
        let frame = (id - 1) / 1000 + 1;
        let _ = writeln!(text, "{frame},{id},20,20,24,60,0.9,-1,-1,-1");
    }
    std::fs::write(&path, text).expect("write MOT");
    let overlay = mot(path);
    let cancel = CancelToken::new();
    let track = registry.open(&overlay, &cancel).expect("MOT opens");
    let deadline = Instant::now() + Duration::from_secs(30);
    while track.snapshot().ingest == Ingest::Reading {
        assert!(Instant::now() < deadline, "ingest timeout");
        thread::sleep(Duration::from_millis(5));
    }
    let timeline =
        Timeline::new((0..200).map(|n| MediaTime(n * 40_000)).collect()).expect("timeline");
    let service = OverlayService::new(registry);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime");
    let ready = || {
        let start = Instant::now();
        let mut viewer = service.open_viewer(
            vec![Some(overlay.clone())],
            timeline.clone(),
            16 << 20,
            Admission::Compute,
        );
        while let Some(event) = runtime.block_on(viewer.next_event(None)) {
            match event {
                OverlayEvent::Status {
                    status: LaneStatus::Ready(status),
                    ..
                } => return (start.elapsed(), status.mean_sample_bytes),
                OverlayEvent::Status {
                    status: LaneStatus::Failed(error),
                    ..
                } => panic!("load: {error:?}"),
                _ => {}
            }
        }
        panic!("viewer closed");
    };
    let first = ready();
    let warm = ready();
    let barrier = Barrier::new(4);
    let start = Instant::now();
    let (copies, held) = thread::scope(|scope| {
        let readers: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    (0..200)
                        .map(|n| {
                            barrier.wait();
                            track.item(n).map(|item| Arc::downgrade(&item))
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let results: Vec<_> = readers
            .into_iter()
            .map(|r| {
                r.join()
                    .expect("reader")
                    .into_iter()
                    .collect::<Result<Vec<_>, _>>()
                    .expect("samples")
            })
            .collect();
        let copies = results[1..]
            .iter()
            .flat_map(|items| items.iter().zip(&results[0]))
            .filter(|(a, b)| !Weak::ptr_eq(a, b))
            .count();
        let held = results[0]
            .iter()
            .filter(|item| item.strong_count() != 0)
            .count();
        (copies, held)
    });
    println!(
        "4 readers × 200 samples: {:?}, {copies} extra items vs first reader, {held} first-reader items still cached",
        start.elapsed()
    );
    println!(
        "viewer ready (time, mean bytes): cold {first:?}, warm {warm:?}, after scrub {:?}",
        ready()
    );
    let history = track.history().expect("history");
    let placement = Placement::new(
        &track.snapshot().keys,
        track.coverage(),
        &timeline,
        &MatchPolicy::default(),
        &cancel,
    )
    .expect("placement");
    let matches = Query {
        enabled: vec![u32::MAX],
        search: Default::default(),
        sort: Sort {
            key: SortKey::FirstSeen,
            descending: false,
        },
    }
    .run(&history, &placement, &cancel)
    .expect("listing");
    for id in ["200000", "absent"] {
        let mut times: Vec<_> = (0..RUNS)
            .map(|_| {
                let start = Instant::now();
                black_box(matches.row_of(&history, black_box(id)));
                start.elapsed()
            })
            .collect();
        let first = times[0];
        times.sort();
        println!(
            "{} rows, locate {id}: first {first:?}, repeated p95 {:?}",
            matches.matched(),
            times[RUNS * 95 / 100]
        );
    }
}
