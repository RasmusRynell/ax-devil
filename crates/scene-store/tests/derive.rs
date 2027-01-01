//! Admission, and the identity of derived lanes.

use std::{
    fs,
    ops::ControlFlow,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

use foundation::{CancelToken, ErrorCode, FrameRate, Interrupt};
use handler_api::{
    Bundle, DecodeError, DecodeSummary, Decoder, Deriver, DeriverSpec, Form, ImageSequence, Input,
    InputMode, LaneSource, OnEqualKey, OverlayRef, SceneSink, Settings, Spec, Values, VideoRef,
};
use scene::{Coverage, FilterPolicy, MatchBasis, Scene, SceneTime, TimeSlice};
use scene_store::{Admission, Ingest, TrackRead, TrackRegistry};

fn wait_for(what: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(5));
    }
}

fn completed(track: &dyn TrackRead) -> usize {
    wait_for("the derived lane", || {
        track.snapshot().ingest != Ingest::Reading
    });
    let result = track.snapshot();
    assert_eq!(result.ingest, Ingest::Complete);
    result.keys.len()
}

/// A decoder that counts its runs. It emits one Scene per line of its file, and with `hold` set waits until it is
/// cancelled.
struct Counting {
    spec: Spec,
    code: Option<[u8; 32]>,
    hold: AtomicBool,
    runs: AtomicUsize,
}

impl Counting {
    fn new(id: &str, code: Option<[u8; 32]>) -> Arc<Self> {
        Arc::new(Self {
            spec: Spec {
                id: id.into(),
                plugin: "test".into(),
                name: id.into(),
                description: None,
                extensions: Vec::new(),
                topics: Vec::new(),
                input_mode: InputMode::Document,
                live: false,
                bases: vec![MatchBasis::Frame],
                default_basis: MatchBasis::Frame,
                options: Form { fields: Vec::new() },
                version: 1,
            },
            code,
            hold: AtomicBool::new(false),
            runs: AtomicUsize::new(0),
        })
    }

    fn runs(&self) -> usize {
        self.runs.load(Ordering::SeqCst)
    }
}

impl Decoder for Counting {
    fn spec(&self) -> &Spec {
        &self.spec
    }

    fn code_hash(&self) -> Option<[u8; 32]> {
        self.code
    }

    fn decode(
        &self,
        input: &mut dyn Input,
        _options: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        if self.hold.load(Ordering::SeqCst) {
            wait_for("the held decoder to be cancelled", || cancel.is_cancelled());
            cancel.check()?;
        }
        let record = input.next(cancel)?.expect("the file");
        let lines = record.bytes.iter().filter(|byte| **byte == b'\n').count();
        for frame in 0..lines {
            let scene = Scene::new(TimeSlice::at(SceneTime::Frame(frame as i64)));
            if let ControlFlow::Break(()) = sink.sample(scene, OnEqualKey::Replace) {
                break;
            }
        }
        Ok(DecodeSummary {
            warnings: Vec::new(),
            filter: FilterPolicy {
                name: "test",
                options: Vec::new(),
            },
            metadata: Vec::new(),
            coverage: Coverage::Dense,
        })
    }
}

/// A deriver that counts its runs and emits one Scene per sample of the first lane in the bundle.
struct CountingDeriver {
    spec: DeriverSpec,
    code: Option<[u8; 32]>,
    runs: AtomicUsize,
}

impl CountingDeriver {
    fn new(id: &str, code: Option<[u8; 32]>) -> Arc<Self> {
        Arc::new(Self {
            spec: DeriverSpec {
                id: id.into(),
                plugin: "test".into(),
                name: id.into(),
                description: None,
                bases: vec![MatchBasis::Frame],
                default_basis: MatchBasis::Frame,
                options: Form { fields: Vec::new() },
                version: 1,
            },
            code,
            runs: AtomicUsize::new(0),
        })
    }

    fn runs(&self) -> usize {
        self.runs.load(Ordering::SeqCst)
    }
}

impl Deriver for CountingDeriver {
    fn spec(&self) -> &DeriverSpec {
        &self.spec
    }

    fn code_hash(&self) -> Option<[u8; 32]> {
        self.code
    }

    fn derive(
        &self,
        bundle: &Bundle,
        _options: &Values,
        sink: &mut dyn SceneSink,
        _cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        let lane = bundle.lanes.values().next().expect("a lane");
        let text = fs::read_to_string(&lane.path).expect("a lane file");
        let lines = text.lines().count() - 1;
        for frame in 0..lines {
            let scene = Scene::new(TimeSlice::at(SceneTime::Frame(frame as i64)));
            if let ControlFlow::Break(()) = sink.sample(scene, OnEqualKey::Replace) {
                break;
            }
        }
        Ok(DecodeSummary {
            warnings: Vec::new(),
            filter: FilterPolicy {
                name: "test",
                options: Vec::new(),
            },
            metadata: Vec::new(),
            coverage: Coverage::Dense,
        })
    }
}

fn registry(
    decoders: &[Arc<Counting>],
    derivers: &[Arc<CountingDeriver>],
    cache: &Path,
) -> TrackRegistry {
    let decoders = decoders.to_vec();
    let derivers = derivers.to_vec();
    TrackRegistry::new(
        move |id| {
            decoders
                .iter()
                .find(|decoder| decoder.spec.id == id)
                .map(|decoder| decoder.clone() as Arc<dyn Decoder>)
        },
        Some(cache),
    )
    .with_derivers(move |id| {
        derivers
            .iter()
            .find(|deriver| deriver.spec.id == id)
            .map(|deriver| deriver.clone() as Arc<dyn Deriver>)
    })
}

fn overlay(handler: &str, source: LaneSource) -> OverlayRef {
    OverlayRef {
        label: handler.into(),
        slot: handler.into(),
        source,
        handler: handler.into(),
        options: Settings::new(),
        metadata: Settings::new(),
    }
}

fn file(handler: &str, path: &Path) -> OverlayRef {
    overlay(handler, LaneSource::File(path.to_path_buf()))
}

/// The number of files in `folder` of the cache.
fn stored(cache: &Path, folder: &str) -> usize {
    fs::read_dir(cache.join(folder)).map_or(0, |entries| entries.filter_map(Result::ok).count())
}

#[test]
fn a_guest_never_runs_plugin_code_to_build_a_lane() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (source, cache) = (dir.path().join("lane.txt"), dir.path().join("cache"));
    fs::write(&source, "a\nb\n").expect("source");
    let plugin = Counting::new("PLUGIN", Some([7; 32]));
    let registry = registry(std::slice::from_ref(&plugin), &[], &cache);
    let lane = file("PLUGIN", &source);
    let cancel = CancelToken::new();

    let unbuilt = registry.open_as(&lane, Admission::Reuse, &cancel);
    assert!(matches!(&unbuilt, Err(Interrupt::Failed(error)) if error.reason == "Not built yet"));
    assert_eq!(plugin.runs(), 0, "nothing was decoded");

    drop(
        registry
            .open_as(&lane, Admission::Compute, &cancel)
            .expect("computes"),
    );
    assert_eq!(plugin.runs(), 1);
    let reused = registry
        .open_as(&lane, Admission::Reuse, &cancel)
        .expect("reuses");
    assert_eq!((reused.snapshot().keys.len(), plugin.runs()), (2, 1));
    drop(reused);

    // A Reuse open that meets a Compute open abandoned before it finished does not start the decode itself.
    let other = dir.path().join("other.txt");
    fs::write(&other, "a\n").expect("source");
    let held = file("PLUGIN", &other);
    plugin.hold.store(true, Ordering::SeqCst);
    let (arrived, lookups) = mpsc::channel();
    let decoder = plugin.clone();
    let registry = TrackRegistry::new(
        move |_| {
            arrived.send(()).expect("decoder lookup");
            Some(decoder.clone())
        },
        Some(&cache),
    );
    let abandoned = CancelToken::new();
    thread::scope(|scope| {
        let computing = scope.spawn(|| registry.open_as(&held, Admission::Compute, &abandoned));
        wait_for("the decode to start", || plugin.runs() == 2);
        let waiting =
            scope.spawn(|| registry.open_as(&held, Admission::Reuse, &CancelToken::new()));
        // Both opens must have reached decoder lookup while the owner was still computing.
        for _ in 0..2 {
            lookups
                .recv_timeout(Duration::from_secs(5))
                .expect("concurrent open");
        }
        abandoned.cancel();
        assert!(matches!(
            computing.join().expect("joined"),
            Err(Interrupt::Cancelled)
        ));
        let waited = waiting.join().expect("joined");
        assert!(matches!(waited, Err(Interrupt::Failed(error)) if error.reason == "Not built yet"));
    });
    assert_eq!(plugin.runs(), 2, "only the abandoned open decoded");
}

#[test]
fn a_decoder_is_refused_a_source_of_the_other_kind() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (input, cache) = (dir.path().join("input.txt"), dir.path().join("cache"));
    fs::write(&input, "a\n").expect("input");
    let base = Counting::new("BASE", None);
    let derived = CountingDeriver::new("DERIVED", None);
    let registry = registry(
        std::slice::from_ref(&base),
        std::slice::from_ref(&derived),
        &cache,
    );
    let bundle = LaneSource::Derived {
        lanes: vec![("input".into(), file("BASE", &input))],
        video: None,
    };

    for lane in [overlay("BASE", bundle), file("DERIVED", &input)] {
        let opened = registry.open_as(&lane, Admission::Compute, &CancelToken::new());
        assert!(
            matches!(&opened, Err(Interrupt::Failed(error)) if error.code == ErrorCode::UnknownHandler),
            "{} was opened",
            lane.handler
        );
    }
    assert_eq!((base.runs(), derived.runs()), (0, 0));
    assert_eq!(stored(&cache, "lanes"), 0, "nothing was built first");
}

#[test]
fn a_derived_lane_rebuilds_when_an_input_changes_and_is_reused_when_it_does_not() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (input, cache) = (dir.path().join("input.txt"), dir.path().join("cache"));
    fs::write(&input, "a\nb\n").expect("input");
    let base = Counting::new("BASE", None);
    let derived = CountingDeriver::new("DERIVED", None);
    let registry = registry(
        std::slice::from_ref(&base),
        std::slice::from_ref(&derived),
        &cache,
    );
    let lane = overlay(
        "DERIVED",
        LaneSource::Derived {
            lanes: vec![("input".into(), file("BASE", &input))],
            video: None,
        },
    );
    let open = || {
        let track = registry
            .open_as(&lane, Admission::Compute, &CancelToken::new())
            .expect("opens");
        completed(&*track)
    };

    assert_eq!((open(), derived.runs()), (2, 1));
    assert_eq!((open(), derived.runs()), (2, 1), "the stored lane is used");
    assert_eq!((stored(&cache, "lanes"), stored(&cache, "derived")), (1, 1));

    fs::write(&input, "a\nb\nc\n").expect("input");
    assert_eq!(
        (open(), derived.runs()),
        (3, 2),
        "the changed input rebuilt it"
    );
    assert_eq!((stored(&cache, "lanes"), stored(&cache, "derived")), (2, 2));
}

#[test]
fn a_derived_lane_with_an_image_sequence_rebuilds_when_one_image_changes() {
    let dir = tempfile::tempdir().expect("temp dir");
    let (input, cache) = (dir.path().join("input.txt"), dir.path().join("cache"));
    fs::write(&input, "a\nb\n").expect("input");
    let images = dir.path().join("img");
    fs::create_dir(&images).expect("images");
    let image = |number: u32| images.join(format!("{number:06}.jpg"));
    for number in 1..=3 {
        fs::write(image(number), "pixels").expect("image");
    }
    let base = Counting::new("BASE", None);
    let derived = CountingDeriver::new("DERIVED", None);
    let registry = registry(
        std::slice::from_ref(&base),
        std::slice::from_ref(&derived),
        &cache,
    );
    let lane = overlay(
        "DERIVED",
        LaneSource::Derived {
            lanes: vec![("input".into(), file("BASE", &input))],
            video: Some(VideoRef::ImageSequence(ImageSequence {
                pattern: images.join("%6d.jpg"),
                start_number: 1,
                frame_rate: FrameRate::new(30, 1).expect("a rate"),
                width: 1,
                height: 1,
                frame_count: 3,
            })),
        },
    );
    let open = || {
        let track = registry
            .open_as(&lane, Admission::Compute, &CancelToken::new())
            .expect("opens");
        completed(&*track);
    };

    open();
    open();
    assert_eq!(derived.runs(), 1, "an untouched sequence is reused");

    // Same pattern, same count, same size: only the middle image's time says it was replaced.
    let replaced = fs::File::options()
        .write(true)
        .open(image(2))
        .expect("image");
    replaced
        .set_modified(SystemTime::now() + Duration::from_secs(60))
        .expect("a new time");
    open();
    assert_eq!(derived.runs(), 2, "a replaced image rebuilt it");
}
