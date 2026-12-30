//! A live lane over a real live track: events once, eviction after the kept frames, and an empty Scene that clears.

use std::{
    sync::{Arc, LazyLock, mpsc},
    thread,
    time::{Duration, Instant},
};

use foundation::{CancelToken, FrameId, Interrupt, MediaTime};
use handler_api::{
    DecodeError, DecodeSummary, Decoder, Form, Input, InputMode, OnEqualKey, Record, SceneSink,
    Settings, Spec, Values,
};
use scene::matching::{MatchPolicy, Sticky, Tolerance};
use scene::{
    BoundingBox, ClassType, Classification, Coverage, Entity, EntityId, Event, FilterPolicy,
    Geometry, MatchBasis, Observation, Operation, Scene, SceneTime, TimeSlice, Value,
};
use scene_store::{Feed, LiveTrack, TrackRead};

use super::{LIVE_KEEP_FRAMES, LiveLane, LiveOut};
use crate::{LanePolicy, window::NONE_CELL};

static SPEC: LazyLock<Spec> = LazyLock::new(|| Spec {
    id: "LIVE_LANE".into(),
    plugin: "test".into(),
    name: "Live lane".into(),
    extensions: Vec::new(),
    topics: Vec::new(),
    description: None,
    input_mode: InputMode::Document,
    live: false,
    bases: vec![MatchBasis::Time],
    default_basis: MatchBasis::Time,
    options: Form::default(),
    version: 1,
});

/// What a record asks for: a Scene with a box, with a Delete event of entity 1 or of entity 2 (`other`), or with
/// nothing. A record that ends in `replace` replaces the events of the sample with its key.
fn scene_of(line: &str) -> Scene {
    let mut parts = line.split(' ');
    let time = SceneTime::Timestamp(MediaTime(parts.next().unwrap().parse().unwrap()));
    let scene = Scene::new(TimeSlice::at(time));
    match parts.next() {
        Some(kind @ ("events" | "other")) => scene
            .with_events(vec![Event::new(
                TimeSlice::at(time),
                Operation::Delete {
                    entity: EntityId::from(if kind == "events" { 1u64 } else { 2 }),
                },
            )])
            .unwrap(),
        Some("empty") => scene,
        // Distinct numeric columns would exceed the item's 32-bit offsets. Encoding refuses them before allocation.
        Some("oversized") => {
            let bounds = BoundingBox::new(0.1, 0.1, 0.2, 0.2).unwrap();
            let entities = (0..24_000_u64).map(|id| {
                let mut class = Classification::new(ClassType::from_static("car"));
                class
                    .attributes
                    .push((format!("attribute{id}").into(), Value::Int(1)));
                let mut observation = Observation::new(time, Geometry::Box(bounds));
                observation.classifications.push(class);
                let mut entity = Entity::new(EntityId::from(id));
                entity.push_observation(observation);
                entity
            });
            scene.with_entities(entities.collect()).unwrap()
        }
        _ => {
            let mut entity = Entity::new(EntityId::from(1u64));
            entity.push_observation(Observation::new(
                time,
                Geometry::Box(BoundingBox::new(0.1, 0.1, 0.2, 0.2).unwrap()),
            ));
            scene.with_entities(vec![entity]).unwrap()
        }
    }
}

struct Lines(Vec<&'static str>, usize);

impl Input for Lines {
    fn next(&mut self, _: &CancelToken) -> Result<Option<Record<'_>>, Interrupt<DecodeError>> {
        self.1 += 1;
        Ok(self.0.get(self.1 - 1).map(|line| Record {
            bytes: line.as_bytes(),
            position: self.1 as u64,
            capture_time: None,
        }))
    }
}

struct Decode;

impl Decoder for Decode {
    fn spec(&self) -> &Spec {
        &SPEC
    }

    fn decode(
        &self,
        input: &mut dyn Input,
        _: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
        while let Some(record) = input.next(cancel)? {
            let line = std::str::from_utf8(record.bytes).unwrap();
            let on_equal_key = if line.ends_with(" replace") {
                OnEqualKey::Replace
            } else {
                OnEqualKey::Merge
            };
            let _ = sink.sample(scene_of(line), on_equal_key);
        }
        Ok(DecodeSummary {
            warnings: Vec::new(),
            filter: FilterPolicy {
                name: "",
                options: Vec::new(),
            },
            metadata: Vec::new(),
            coverage: Coverage::Sparse,
        })
    }
}

/// Gives the one session, then no more.
struct Once(Option<Lines>);

impl Feed for Once {
    fn next_input(&mut self, _: &CancelToken) -> Option<Box<dyn Input + Send>> {
        Some(Box::new(self.0.take()?))
    }
}

/// Gives its records, then what the test sends, and holds the session open until the track is dropped: the last
/// sample stays open.
struct Open(Lines, mpsc::Receiver<&'static str>);

impl Input for Open {
    fn next(&mut self, cancel: &CancelToken) -> Result<Option<Record<'_>>, Interrupt<DecodeError>> {
        if self.0.1 < self.0.0.len() {
            return self.0.next(cancel);
        }
        while !cancel.is_cancelled() {
            if let Ok(line) = self.1.recv_timeout(Duration::from_millis(2)) {
                self.0 = Lines(vec![line], 0);
                return self.0.next(cancel);
            }
        }
        Err(Interrupt::Cancelled)
    }
}

struct Held(Option<Open>);

impl Feed for Held {
    fn next_input(&mut self, _: &CancelToken) -> Option<Box<dyn Input + Send>> {
        Some(Box::new(self.0.take()?))
    }
}

/// A feed the test can keep writing to, with the last sample still open.
fn open_track(
    lines: Vec<&'static str>,
    cap: usize,
) -> (Arc<LiveTrack>, mpsc::Sender<&'static str>) {
    let (more, later) = mpsc::channel();
    let feed = Held(Some(Open(Lines(lines, 0), later)));
    let values = SPEC.options.validate(&Settings::new()).unwrap();
    let track = LiveTrack::start(Arc::new(Decode), values, Box::new(feed), cap).unwrap();
    (track, more)
}

/// A track holding the samples the lines make, all published.
fn track_of(lines: &[&'static str]) -> Arc<LiveTrack> {
    let values = SPEC.options.validate(&Settings::new()).unwrap();
    let feed = Once(Some(Lines(lines.to_vec(), 0)));
    let track = LiveTrack::start(Arc::new(Decode), values, Box::new(feed), 100).unwrap();
    let newest = lines.last().unwrap().split(' ').next().unwrap();
    wait_for_sample(&track, MediaTime(newest.parse().unwrap()));
    track
}

fn wait_for_sample(track: &LiveTrack, newest: MediaTime) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while track
        .snapshot()
        .keys
        .times
        .as_ref()
        .and_then(|times| times.get(times.len().checked_sub(1)?))
        != Some(newest)
    {
        assert!(Instant::now() < deadline, "the samples never arrived");
        thread::sleep(Duration::from_millis(2));
    }
}

/// A lane that has seen none of the samples the track holds, as if it had attached before they arrived.
fn lane_over(track: &Arc<LiveTrack>) -> LiveLane {
    let mut lane = LiveLane::new(track.clone(), &track.snapshot(), 0, 0, 1);
    lane.reported = None;
    lane
}

fn frame(n: u64, at: i64) -> FrameId {
    FrameId {
        sequence_id: n,
        timestamp: MediaTime(at),
    }
}

fn release(lane: &mut LiveLane, track: &LiveTrack, frame: FrameId) -> LiveOut {
    let policy = LanePolicy {
        subscribed: true,
        ..LanePolicy::default()
    };
    lane.release(frame, &track.snapshot(), &policy)
}

#[test]
fn a_sample_reports_its_events_once_the_first_time_it_is_shown() {
    let track = track_of(&["0 events", "100000", "200000 events", "300000"]);
    let mut lane = lane_over(&track);

    let first = release(&mut lane, &track, frame(0, 0));
    let reported = first.events.expect("sample 0 has events");
    assert_eq!(reported.samples.len(), 1);
    assert_eq!(reported.samples[0].time, MediaTime(0));
    assert_eq!(first.items.len(), 1);

    // The same sample again, retained or tolerated: nothing new, no resend.
    let again = release(&mut lane, &track, frame(1, 40_000));
    assert_eq!((again.events, again.items.len()), (None, 0));

    // Samples 1 and 2 fall between these frames; sample 2 is shown and sample 1 has none.
    let skipped = release(&mut lane, &track, frame(2, 200_000));
    let reported = skipped.events.expect("sample 2 has events");
    assert_eq!(reported.samples.len(), 1);
    assert_eq!(reported.samples[0].time, MediaTime(200_000));
    assert_eq!(skipped.map.samples, [2]);

    // Nothing is reported twice, even for a sample later shown again.
    assert_eq!(release(&mut lane, &track, frame(3, 210_000)).events, None);
}

#[test]
fn a_lane_that_attaches_late_reports_only_what_arrives_after() {
    let track = track_of(&["0 events", "100000 events"]);
    let mut lane = LiveLane::new(track.clone(), &track.snapshot(), 0, 0, 1);
    // The retained samples were reported to the viewers that were there, or are history for this one.
    assert_eq!(release(&mut lane, &track, frame(0, 100_000)).events, None);
}

#[test]
fn a_sample_outside_the_tolerance_still_reports_its_events() {
    let track = track_of(&["0 events", "100000"]);
    let mut lane = lane_over(&track);

    // The next frame comes long after both samples: nothing is drawn, yet the event was never reported.
    let late = release(&mut lane, &track, frame(0, 5_000_000));
    assert_eq!(late.map.samples, [NONE_CELL]);
    let reported = late.events.expect("sample 0 has events");
    assert_eq!(reported.samples[0].time, MediaTime(0));
    assert_eq!(release(&mut lane, &track, frame(1, 5_040_000)).events, None);
}

#[test]
fn a_sample_is_evicted_when_none_of_the_last_frames_refers_to_it() {
    let track = track_of(&["0", "100000"]);
    let mut lane = lane_over(&track);
    assert_eq!(release(&mut lane, &track, frame(0, 0)).map.samples, [0]);

    let mut evictions = Vec::new();
    for n in 0..LIVE_KEEP_FRAMES as u64 {
        let out = release(&mut lane, &track, frame(n + 1, 100_000 + n as i64 * 1_000));
        assert_eq!(out.map.samples, [1]);
        evictions.push(out.evict);
    }
    // Frame 0 still counts for sample 0 until the keep window has moved past it.
    let (last, before) = evictions.split_last().unwrap();
    assert!(before.iter().all(Vec::is_empty), "{before:?}");
    assert_eq!(last, &[0]);
    assert!(
        release(&mut lane, &track, frame(99, 110_000))
            .evict
            .is_empty()
    );
}

#[test]
fn empty_and_unencodable_samples_clear_the_boxes_until_a_healthy_sample_arrives() {
    let track = track_of(&["0", "100000 empty", "200000 oversized", "300000"]);
    let mut lane = lane_over(&track);
    assert_eq!(release(&mut lane, &track, frame(0, 0)).map.samples, [0]);

    // Before the empty sample's time the future sample never shows early.
    let early = release(&mut lane, &track, frame(1, 99_000));
    assert_eq!(early.map.samples, [0]);

    // Sticky would keep sample 0 here if the empty sample were ignored.
    let out = release(&mut lane, &track, frame(2, 105_000));
    assert_eq!(out.map.samples, [1]);
    assert_eq!(out.items.len(), 1);
    assert_eq!(out.items[0].sample, 1);
    assert_eq!(out.items[0].item, track.empty_item());

    let failed = release(&mut lane, &track, frame(3, 200_000));
    assert_eq!(failed.map.samples, [2]);
    assert_eq!(failed.items[0].item, out.items[0].item);
    let healthy = release(&mut lane, &track, frame(4, 300_000));
    assert_eq!(healthy.map.samples, [3]);
    assert_eq!(healthy.items[0].item, track.item(3).unwrap());
    assert_ne!(healthy.items[0].item, out.items[0].item);
}

#[test]
fn sticky_keeps_only_a_sample_that_matched_a_frame() {
    let track = track_of(&["1000000", "1075000", "1100000"]);
    let mut lane = lane_over(&track);
    let policy = LanePolicy {
        matching: MatchPolicy {
            tolerance: Tolerance::PreviousWithin(MediaTime(10_000)),
            ..MatchPolicy::default()
        },
        subscribed: true,
    };
    let mut cell = |n: u64, at: i64| {
        let out = lane.release(frame(n, at), &track.snapshot(), &policy);
        (out.map.samples[0], out.map.kinds[0])
    };

    // The first frame comes 40 ms after the only sample at that time: it never matched one, so it is stale.
    assert_eq!(cell(0, 1_040_000), (NONE_CELL, 0));
    // Sample 1 is 5 ms back and admitted.
    assert_eq!(cell(1, 1_080_000), (1, 1));
    // Sample 2 misses the tolerance, so it is discarded and sample 1 stays.
    assert_eq!(cell(2, 1_200_000), (1, 2));
    // The sticky timeout counts from the admitted sample.
    assert_eq!(cell(3, 3_125_000), (1, 2));
    assert_eq!(cell(4, 3_125_001), (NONE_CELL, 0));
}

#[test]
fn sticky_turned_back_on_starts_empty_until_a_new_match() {
    let track = track_of(&["1000000", "2000000", "3000000"]);
    let mut lane = lane_over(&track);
    let sticky = |enabled| Sticky {
        enabled,
        ..Sticky::default()
    };
    let policy = |enabled| LanePolicy {
        matching: MatchPolicy {
            sticky: sticky(enabled),
            ..MatchPolicy::default()
        },
        subscribed: true,
    };
    let cell = |lane: &mut LiveLane, n: u64, at: i64, enabled: bool| {
        let out = lane.release(frame(n, at), &track.snapshot(), &policy(enabled));
        (out.map.samples[0], out.map.kinds[0])
    };

    assert_eq!(cell(&mut lane, 0, 1_010_000, true), (0, 1));
    assert_eq!(cell(&mut lane, 1, 1_500_000, true), (0, 2));
    // Sticky toggled while no frame is released (a paused viewer) forgets sample 0.
    lane.set_policy(2, sticky(false));
    lane.set_policy(3, sticky(true));
    assert_eq!(cell(&mut lane, 2, 1_600_000, true), (NONE_CELL, 0));
    // A sample that matches while sticky is off is not kept for when it is on again.
    assert_eq!(cell(&mut lane, 3, 2_010_000, false), (1, 1));
    assert_eq!(cell(&mut lane, 4, 2_500_000, true), (NONE_CELL, 0));
    // A new match is kept again.
    assert_eq!(cell(&mut lane, 5, 3_010_000, true), (2, 1));
    assert_eq!(cell(&mut lane, 6, 3_500_000, true), (2, 2));
}

#[test]
fn events_that_join_a_sample_after_a_deadline_frame_showed_it_open_are_reported() {
    let (track, more) = open_track(vec!["0", "100000 events"], 100);
    wait_for_sample(&track, MediaTime(0));
    let mut lane = lane_over(&track);
    let policy = LanePolicy {
        subscribed: true,
        ..LanePolicy::default()
    };

    // The frame cannot wait for the sample at 100 ms to close, and reports the event it has.
    let first = lane.release(frame(0, 100_000), &track.snapshot_with_open(), &policy);
    assert_eq!(first.map.samples, [1]);
    assert_eq!(first.items[0].sample, 1);
    assert_eq!(first.items[0].data_revision, first.map.data_revision);
    assert_eq!(
        first
            .events
            .expect("the open sample has an event")
            .samples
            .len(),
        1
    );

    // More joins it: the track is numbered anew, and the new event is reported, only it.
    more.send("100000 events").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while track.snapshot().generation != 1 {
        assert!(Instant::now() < deadline, "the second record never arrived");
        thread::sleep(Duration::from_millis(2));
    }
    let second = lane.release(frame(1, 140_000), &track.snapshot_with_open(), &policy);
    assert_ne!(second.map.data_revision, first.map.data_revision);
    assert_eq!(second.map.samples, [1]);
    assert_eq!(second.items[0].sample, 1);
    assert_eq!(second.items[0].data_revision, second.map.data_revision);
    let reported = second.events.expect("the joined event is reported").samples;
    assert_eq!((reported.len(), reported[0].events.len()), (1, 1));
    assert_eq!(reported[0].time, MediaTime(100_000));
    assert_eq!(
        lane.release(frame(2, 180_000), &track.snapshot_with_open(), &policy)
            .events,
        None
    );
}

#[test]
fn a_lane_attached_while_a_sample_is_open_does_not_repeat_the_events_already_shown_from_it() {
    let (track, _more) = open_track(vec!["0", "100000 events"], 100);
    wait_for_sample(&track, MediaTime(0));
    let open = track.snapshot_with_open();
    let mut lane = LiveLane::new(track.clone(), &open, 0, 0, 1);
    let policy = LanePolicy {
        subscribed: true,
        ..LanePolicy::default()
    };
    let out = lane.release(frame(0, 100_000), &open, &policy);
    assert_eq!(out.events, None);
}

#[test]
fn events_that_replace_the_open_sample_after_attaching_are_reported() {
    let (track, more) = open_track(vec!["0", "100000 events"], 100);
    wait_for_sample(&track, MediaTime(0));
    let mut lane = LiveLane::new(track.clone(), &track.snapshot_with_open(), 0, 0, 1);
    let policy = LanePolicy {
        subscribed: true,
        ..LanePolicy::default()
    };

    // Another event takes the place of the one the viewer has, before the next frame.
    more.send("100000 other replace").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while track.snapshot().generation != 1 {
        assert!(Instant::now() < deadline, "the replacement never arrived");
        thread::sleep(Duration::from_millis(2));
    }
    let out = lane.release(frame(0, 140_000), &track.snapshot_with_open(), &policy);
    let reported = out.events.expect("the replacing event is reported").samples;
    assert_eq!(reported.len(), 1);
    assert_eq!(reported[0].events, scene_of("100000 other").events());
    assert_eq!(reported[0].time, MediaTime(100_000));
    assert_eq!(
        lane.release(frame(1, 180_000), &track.snapshot_with_open(), &policy)
            .events,
        None
    );
}

#[test]
fn a_lane_that_the_track_outran_reports_the_samples_it_kept_and_a_gap_once() {
    let (track, more) = open_track(vec![], 4);
    let mut lane = LiveLane::new(track.clone(), &track.snapshot(), 0, 0, 1);
    more.send("0 events").unwrap();
    more.send("100000 events").unwrap();
    wait_for_sample(&track, MediaTime(0));
    let first = release(&mut lane, &track, frame(0, 0));
    assert_eq!(first.events.unwrap().samples[0].time, MediaTime(0));

    // Five closed samples overrun the four-sample track. It drops the three oldest together.
    for line in ["200000 events", "300000 events", "400000 events", "500000"] {
        more.send(line).unwrap();
    }
    wait_for_sample(&track, MediaTime(400_000));
    let out = release(&mut lane, &track, frame(1, 500_000));
    let reported = out.events.expect("the kept samples have events").samples;
    let times: Vec<_> = reported.iter().map(|sample| sample.time).collect();
    assert_eq!(times, [MediaTime(300_000), MediaTime(400_000)]);
    assert_eq!(lane.take_gap(), Some(MediaTime(0)));
    assert_eq!(lane.take_gap(), None);

    // Reading again finds nothing more lost.
    assert_eq!(release(&mut lane, &track, frame(2, 540_000)).events, None);
    assert_eq!(lane.take_gap(), None);
}
