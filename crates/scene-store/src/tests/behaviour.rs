//! Sharing, ordering, memory bound, cancellation and failures.

use std::{
    sync::{Once, mpsc},
    thread,
    time::{Duration, Instant},
};

use foundation::Timeline;
use handlers::Handlers;
use scene::matching::{MatchPolicy, Selection, Sticky, Tolerance, select};

use super::*;

fn failure(result: Result<Arc<Track>, Interrupt<foundation::UserError>>) -> foundation::UserError {
    match result {
        Err(Interrupt::Failed(error)) => error,
        Err(Interrupt::Cancelled) => panic!("cancelled"),
        Ok(_) => panic!("opened"),
    }
}

#[test]
fn two_opens_share_one_track_until_both_let_go() {
    let fixture = Fixture::new(Shape::Frames {
        frames: 3,
        boxes: 1,
    });
    let (first, second) = (fixture.open(), fixture.open());
    assert!(Arc::ptr_eq(&first, &second));

    let shared = Arc::downgrade(&first);
    drop((first, second));
    assert!(shared.upgrade().is_none());
    let again = fixture.open();

    assert_eq!(
        fixture.decoder.runs(),
        1,
        "reopening reads the artifact, it does not decode"
    );
    assert!(again.scene(0).is_ok());
}

#[test]
fn concurrent_opens_share_one_retry_after_the_first_is_cancelled() {
    let mut fixture = Fixture::new(Shape::Frames {
        frames: 10,
        boxes: 1,
    });
    let (arrived, opens) = mpsc::channel();
    let decoder = fixture.decoder.clone();
    fixture.registry = TrackRegistry::new(
        move |_| {
            arrived.send(()).expect("a caller entered open");
            Some(decoder.clone())
        },
        Some(&fixture.cache()),
    );
    let token = CancelToken::new();
    let (reached, signal) = mpsc::channel();
    let first = Once::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    let remaining = move || deadline.saturating_duration_since(Instant::now());
    fixture.decoder.on_scene(move |frame, cancel| {
        if frame == 3 {
            first.call_once(|| {
                reached.send(()).expect("sent");
                while !cancel.is_cancelled() {
                    assert!(Instant::now() < deadline, "the decode was never cancelled");
                    thread::sleep(Duration::from_millis(1));
                }
            });
        }
    });

    thread::scope(|scope| {
        let leader = scope.spawn(|| fixture.registry.open(&fixture.overlay(), &token));
        signal
            .recv_timeout(remaining())
            .expect("the decode started");
        let waiters: Vec<_> = (0..3).map(|_| scope.spawn(|| fixture.open())).collect();
        // All four calls reached decoder lookup while the first decode was still underway.
        for _ in 0..=waiters.len() {
            opens.recv_timeout(remaining()).expect("concurrent open");
        }
        token.cancel();

        assert!(matches!(
            leader.join().expect("joined"),
            Err(Interrupt::Cancelled)
        ));
        let tracks: Vec<_> = waiters
            .into_iter()
            .map(|w| w.join().expect("joined"))
            .collect();
        assert!(tracks.iter().all(|track| Arc::ptr_eq(track, &tracks[0])));
        assert!(tracks[0].scene(9).is_ok(), "a complete replacement");
    });

    assert_eq!(fixture.decoder.runs(), 2);
    let leftovers = fixture.artifacts();
    assert_eq!(
        leftovers.len(),
        1,
        "only the finished artifact: {leftovers:?}"
    );
    assert!(!leftovers[0].to_string_lossy().ends_with(".tmp"));
}

#[test]
fn a_cancelled_open_leaves_nothing_behind() {
    let fixture = Fixture::new(Shape::Frames {
        frames: 10,
        boxes: 1,
    });
    fixture.decoder.on_scene(|frame, cancel| {
        if frame == 4 {
            cancel.cancel();
        }
    });

    let result = fixture
        .registry
        .open(&fixture.overlay(), &CancelToken::new());

    assert!(matches!(result, Err(Interrupt::Cancelled)));
    assert_eq!(fixture.artifacts(), Vec::<PathBuf>::new());
    let before_cancel = CancelToken::new();
    before_cancel.cancel();
    assert!(matches!(
        fixture.registry.open(&fixture.overlay(), &before_cancel),
        Err(Interrupt::Cancelled)
    ));
}

#[test]
fn a_file_mixing_frame_numbers_and_timestamps_is_rejected() {
    let fixture = Fixture::new(Shape::Mixed);

    let error = failure(
        fixture
            .registry
            .open(&fixture.overlay(), &CancelToken::new()),
    );

    assert!(
        error.reason.contains("mixes frame numbers and timestamps"),
        "{error}"
    );
    assert!(fixture.is_about_source(&error), "{error:?}");
    assert_eq!(fixture.artifacts(), Vec::<PathBuf>::new());
}

#[test]
fn samples_are_sorted_by_key_and_a_repeated_key_keeps_the_last_record() {
    let mut fixture = Fixture::new(Shape::Shuffled);

    let track = fixture.open();

    let keys = track.snapshot().keys.clone();
    let key = |frame, sample| FrameKey { frame, sample };
    assert_eq!(
        keys,
        SampleKeys {
            // Samples are in time order, each found by the position in the file of its record.
            frames: Some(vec![key(0, 2), key(2, 1), key(3, 0)].into()),
            times: Some(vec![MediaTime(1_000), MediaTime(2_000), MediaTime(3_000)].into())
        }
    );
    // File order: 3000 (1 box), 1000 (2), 2000 (3), 1000 again (4), which replaces record 1.
    let timeline =
        Timeline::new([0, 1_000, 2_000, 3_000].map(MediaTime).to_vec()).expect("timeline");
    let boxes_shown = |basis| -> Vec<Option<usize>> {
        let policy = MatchPolicy {
            basis: Some(basis),
            tolerance: Tolerance::Exact,
            sticky: Sticky {
                enabled: false,
                timeout: None,
            },
        };
        if basis == MatchBasis::Frame {
            let placement = crate::Placement::new(
                &keys,
                track.coverage(),
                &timeline,
                &policy,
                &CancelToken::new(),
            )
            .unwrap();
            assert_eq!(placement.bounds(&[[0, 0]]), Some((3, 3)));
            assert_eq!(placement.bounds(&[[0, 0], [2, 2]]), Some((0, 3)));
            let spans = placement.spans(&[[0, 0], [2, 2]]);
            assert_eq!(placement.presence(&spans, 4), [[0, 0], [3, 3]]);
            assert_eq!(placement.spans(&[[0, 2]]), [[0, 0], [2, 3]]);
        }
        (0..4)
            .map(|frame| {
                let id = timeline.frame(frame).expect("frame");
                match select(&keys, track.coverage(), id, &timeline, &policy) {
                    Selection::Sample { index, .. } => {
                        Some(track.scene(index).expect("scene").entities().len())
                    }
                    Selection::None | Selection::Empty => None,
                }
            })
            .collect()
    };
    assert_eq!(
        boxes_shown(MatchBasis::Frame),
        [Some(1), None, Some(3), Some(4)],
        "frame k shows record k; the replaced record 1 leaves its frame empty"
    );
    assert_eq!(
        boxes_shown(MatchBasis::Time),
        [None, Some(4), Some(3), Some(1)],
        "by time each timestamp finds its own sample"
    );
    let boxes: Vec<_> = (0..3)
        .map(|i| track.scene(i).expect("scene").entities().len())
        .collect();
    assert_eq!(
        boxes,
        [4, 3, 1],
        "the Scenes with 4, 3 and 1 boxes were emitted last for their keys"
    );
    assert!(
        track
            .warnings()
            .iter()
            .any(|w| w.problem.contains("replaced by a later one"))
    );
    drop(track);
    fixture.restart();
    assert_eq!(
        fixture.open().snapshot().keys,
        keys,
        "the artifact keeps both"
    );
    assert_eq!(fixture.decoder.runs(), 1);
}

#[test]
fn the_scene_cache_stays_under_its_bound_over_a_long_track() {
    const BOUND: usize = 256 * 1024;
    let mut fixture = Fixture::new(Shape::Frames {
        frames: 10_000,
        boxes: 20,
    });
    fixture.registry =
        Fixture::registry_over(&fixture.decoder, Some(&fixture.cache())).with_scene_cache(BOUND);
    let track = fixture.open();
    assert_eq!(track.snapshot().keys.len(), 10_000);

    let first = Arc::downgrade(&track.scene(0).expect("first"));
    assert_eq!(
        first.upgrade().expect("resident scene").time().start(),
        SceneTime::Frame(0)
    );
    // The stride is coprime to 10,000, so this visits each remaining sample once.
    for step in 1..10_000 {
        let frame = step * 7919 % 10_000;
        let scene = track.scene(frame).expect("scene");
        assert_eq!(scene.time().start(), SceneTime::Frame(frame as i64));
        assert!((1..=BOUND).contains(&track.cached_bytes()));
    }
    assert!(
        first.upgrade().is_none(),
        "pressure evicted the first scene"
    );
    let recent = track.scene(42).expect("scene");
    assert!(
        Arc::ptr_eq(&recent, &track.scene(42).expect("scene")),
        "a resident Scene is shared"
    );
    assert!(track.scene(10_000).is_err(), "past the last sample");
}

#[test]
fn a_sample_item_is_the_encoded_scene_and_is_served_from_the_cache_the_second_time() {
    let fixture = Fixture::new(Shape::Shuffled);
    let track = fixture.open();

    let first = track.item(0).expect("first item");
    let item = track.item(1).expect("item");
    assert_ne!(item, first, "the samples have different box counts");

    let scene = track.scene(1).expect("scene");
    let expected =
        scene::serial::columns::encode_sample_item(&scene, track.filter()).expect("encodes");
    assert_eq!(&*item, expected.as_slice());
    assert!(Arc::ptr_eq(&item, &track.item(1).expect("item")));
    assert!(track.item(3).is_err(), "past the last sample");
}

#[test]
fn without_a_cache_folder_nothing_is_written_and_nothing_is_reused() {
    let fixture = Fixture::new(Shape::Frames {
        frames: 3,
        boxes: 1,
    });
    let registry = Fixture::registry_over(&fixture.decoder, None);
    let token = CancelToken::new();

    let track = registry.open(&fixture.overlay(), &token).expect("opens");
    assert!(track.scene(2).is_ok());
    drop(track);
    registry
        .open(&fixture.overlay(), &token)
        .map(drop)
        .expect("opens");

    assert_eq!(fixture.decoder.runs(), 2);
    assert!(!fixture.cache().exists());
}

#[test]
fn failures_name_the_file_and_leave_no_artifact() {
    let fixture = Fixture::new(Shape::Frames {
        frames: 3,
        boxes: 1,
    });
    let token = CancelToken::new();

    let mut missing = fixture.overlay();
    missing.source = LaneSource::File(fixture.dir.path().join("nope.txt"));
    assert!(
        failure(fixture.registry.open(&missing, &token))
            .reason
            .contains("Cannot find")
    );

    let mut unknown = fixture.overlay();
    unknown.handler = "NOPE".into();
    let error = failure(fixture.registry.open(&unknown, &token));
    assert!(
        error.reason.contains("No decoder") && error.reason.contains("NOPE"),
        "{error}"
    );

    fs::write(&fixture.source, b"broken").expect("source");
    let error = failure(fixture.registry.open(&fixture.overlay(), &token));
    assert_eq!(error.reason, "line 1: not a test file");
    assert!(fixture.is_about_source(&error), "{error:?}");
    assert_eq!(fixture.artifacts(), Vec::<PathBuf>::new());
    fs::write(&fixture.source, b"repaired\n").expect("fixed source");
    assert!(fixture.open().scene(0).is_ok(), "an open can recover");
}

#[cfg(unix)]
#[test]
fn artifacts_and_their_folder_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new(Shape::Frames {
        frames: 2,
        boxes: 1,
    });
    drop(fixture.open());

    let mode = |path: &Path| fs::metadata(path).expect("metadata").permissions().mode() & 0o777;

    assert_eq!(mode(&fixture.artifacts()[0]), 0o600);
    assert_eq!(mode(&fixture.cache().join("scenes")), 0o700);
}

#[test]
fn the_real_mot_decoder_round_trips_through_an_artifact() {
    let dir = tempfile::tempdir().expect("temp dir");
    let ground_truth =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/oracle/mot/gt.txt");
    let overlay = |width: u32| OverlayRef {
        label: "GT".into(),
        slot: "GT".into(),
        source: LaneSource::File(ground_truth.clone()),
        handler: "MOT_FILE".into(),
        options: Settings::from_iter([
            ("width".to_owned(), width.into()),
            ("height".to_owned(), 480.into()),
        ]),
        metadata: Default::default(),
    };
    let token = CancelToken::new();
    let open = |overlay: &OverlayRef| {
        TrackRegistry::new(Handlers::built_in().decoder_lookup(), Some(dir.path()))
            .open(overlay, &token)
            .map_err(|_| "open failed")
            .expect("opens")
    };

    let cold = open(&overlay(640));
    let warm = open(&overlay(640));
    let wide = open(&overlay(1280));
    let left = |track: &Track| {
        track
            .scene(0)
            .expect("scene")
            .entity("1")
            .expect("object 1")
            .latest_observation()
            .expect("observation")
            .geometry
            .bounds()
            .left()
    };
    assert_eq!(
        [left(&cold), left(&warm), left(&wide)],
        [100.0 / 640.0, 100.0 / 640.0, 100.0 / 1280.0]
    );

    for track in [&cold, &warm] {
        assert_eq!(track.snapshot().keys, frame_keys(&[0, 1, 3]));
        assert_eq!(track.coverage(), Coverage::Sparse);
        assert_eq!(track.warnings().len(), 1);
        assert_eq!(track.filter().options.len(), 14);
    }
    assert_eq!(cold.scene(2).expect("scene"), warm.scene(2).expect("scene"));
    assert_eq!(cold.scene(0).expect("scene").entities().len(), 3);
}
