//! What the viewer holds, against a model of the viewer that applies the events in order: the backend alone decides
//! what is held (`Evict`), which map cells are kept (`Window`) and stays within the byte budget.

use foundation::{MediaTime, Timeline};
use scene::MatchBasis;
use scene::matching::MatchPolicy;
use scene_store::Admission;

use super::{
    Env, receive, sample_ids, shown, until_ready,
    viewer_model::{Rig, backward, evicted, exact, samples, sticky},
    want,
};
use crate::{NONE_CELL, OverlayEvent};

#[test]
fn a_sticky_sample_that_stays_selected_across_a_jump_is_neither_evicted_nor_sent_again() {
    let env = Env::new();
    let mut rig = Rig::sparse(&env, [0], 21, 1);
    rig.policy(0, 1, sticky(), true);
    rig.want(want(1, 1, 1));
    rig.pump();
    rig.check();
    assert_eq!(rig.sent(), [0]);

    rig.want(want(10, 1, 1));
    let jumped = rig.pump();

    assert!(
        samples(&jumped).is_empty() && evicted(&jumped).is_empty(),
        "{jumped:?}"
    );
    assert!(matches!(
        jumped[0],
        OverlayEvent::Window { first: 9, last: 11 }
    ));
    assert_eq!(
        rig.model.cells.get(&(0, 10)),
        Some(&0),
        "the new map names the sample the viewer holds"
    );
    rig.check();
}

#[test]
fn a_more_urgent_sample_evicts_the_least_urgent_to_make_room_before_it_goes() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..10, 10, 1);
    rig.budget(2);
    rig.policy(0, 1, shown().0.expect("policy"), true);
    rig.want(want(1, 1, 2));
    rig.pump();
    rig.check();
    assert_eq!(
        rig.sent(),
        [1, 2],
        "sample 0 and 3 wait: both sent samples outrank them"
    );

    // Sample 3 is the playhead and outranks 1 and 2, which now rank by their distance behind it.
    rig.want(want(3, 2, 0));
    let moved = rig.pump();

    let evict = moved
        .iter()
        .position(|event| matches!(event, OverlayEvent::Evict { samples, .. } if samples == &[1]))
        .expect("the least urgent sample is evicted");
    let sample = moved
        .iter()
        .position(|event| matches!(event, OverlayEvent::Sample(item) if item.sample == 3))
        .expect("sample 3 is sent");
    assert!(
        evict < sample,
        "the eviction precedes the sample that needs the room"
    );
    assert_eq!(rig.sent(), [2, 3]);
    rig.check();
}

#[test]
fn a_narrower_window_is_told_before_the_maps_selected_for_it() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..30, 30, 1);
    rig.policy(0, 1, shown().0.expect("policy"), true);
    rig.want(want(10, 3, 3));
    rig.pump();
    rig.check();

    rig.want(want(10, 1, 1));
    let narrowed = rig.pump();
    assert!(matches!(
        narrowed[0],
        OverlayEvent::Window { first: 9, last: 11 }
    ));
    assert!(
        rig.model
            .cells
            .keys()
            .all(|&(_, frame)| (9..=11).contains(&frame))
    );
    rig.check();

    rig.want(want(10, 3, 3));
    let widened = rig.pump();
    let window = widened
        .iter()
        .position(|event| matches!(event, OverlayEvent::Window { first: 7, last: 13 }))
        .expect("the window is told");
    let first_map = widened
        .iter()
        .position(|event| matches!(event, OverlayEvent::Map(_)))
        .expect("the maps of the new frames");
    assert!(window < first_map);
    rig.check();
}

#[test]
fn a_sample_handed_back_is_sent_again_and_a_stale_hand_back_does_not_undo_the_resend() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..10, 10, 1);
    rig.policy(0, 1, shown().0.expect("policy"), true);
    rig.want(want(5, 0, 0));
    let first = rig.pump();
    let Some(OverlayEvent::Sample(old)) =
        first.iter().find(|e| matches!(e, OverlayEvent::Sample(_)))
    else {
        panic!("a sample is sent");
    };

    rig.state.undelivered(&OverlayEvent::Sample(old.clone()));
    let again = rig.pump();
    let [OverlayEvent::Sample(new)] = &again[..] else {
        panic!("the sample is sent again: {again:?}");
    };
    assert_ne!(new.serial, old.serial);

    rig.state.undelivered(&OverlayEvent::Sample(old.clone()));
    assert!(
        rig.pump().is_empty(),
        "the older send does not un-send the newer"
    );
    rig.check();
}

#[test]
fn a_policy_change_sends_maps_and_missing_samples_and_flipping_back_sends_nothing() {
    let env = Env::new();
    // Samples at frames 0 and 5: exact selects 1 at frame 5 only, sticky also 0 for the frames before it.
    let mut rig = Rig::sparse(&env, [0, 5], 10, 1);
    rig.policy(0, 1, exact(), true);
    rig.want(want(5, 2, 2));
    rig.pump();
    assert_eq!(rig.sent(), [1]);

    rig.policy(0, 2, sticky(), true);
    let sticky_sent = rig.pump();
    assert_eq!(
        samples(&sticky_sent),
        [0],
        "the sample the viewer holds is not sent again"
    );
    assert!(
        sticky_sent
            .iter()
            .any(|event| matches!(event, OverlayEvent::Map(_)))
    );
    rig.check();

    rig.policy(0, 3, exact(), true);
    let exact_sent = rig.pump();
    assert_eq!(
        evicted(&exact_sent),
        [0],
        "the sample only the old policy needed is evicted"
    );
    rig.check();

    // Flipped back before the eviction goes out: the viewer still holds the sample.
    rig.policy(0, 4, sticky(), true);
    rig.pump();
    rig.policy(0, 5, exact(), true);
    rig.policy(0, 6, sticky(), true);
    let flipped = rig.pump();
    assert!(
        samples(&flipped).is_empty() && evicted(&flipped).is_empty(),
        "{flipped:?}"
    );
    rig.check();
}

#[test]
fn a_new_revision_discards_pending_evictions_and_old_encodes_and_resends_the_window() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..20, 20, 1);
    rig.policy(0, 1, shown().0.expect("policy"), true);
    rig.want(want(10, 2, 2));
    rig.pump();
    // Samples 8 and 9 await eviction, 10 to 12 are still held and 13 is being encoded.
    rig.want(want(12, 2, 2));
    let (sample, old) = rig.state.next_encode(0).expect("a new sample");
    assert_eq!((sample, old), (13, 1));

    rig.state
        .finish_load(0, Ok((rig.track.clone(), 100)), &rig.timeline);
    // The old worker returns an empty item and a problem after the new load reused the index.
    rig.state.finish_encode(
        0,
        old,
        sample,
        rig.track.empty_item(),
        Some("old read error".into()),
    );

    let pulled = rig.pump();
    assert_eq!(rig.model.revision, 2);
    assert!(evicted(&pulled).is_empty());
    assert!(
        !pulled
            .iter()
            .any(|event| matches!(event, OverlayEvent::Problem { .. }))
    );
    assert_eq!(samples(&pulled), [12, 13, 14, 11, 10]);
    let expected = rig.track.item(13).expect("current sample");
    assert!(pulled.iter().any(|event| matches!(event, OverlayEvent::Sample(item) if item.sample == 13 && item.item == expected)));
    assert_eq!(rig.model.cells[&(0, 13)], 13);
    rig.check();
}

#[test]
fn a_delayed_encode_after_a_seek_keeps_the_queue_bounded_and_the_playhead_first() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..20, 20, 1);
    rig.policy(0, 1, shown().0.expect("policy"), true);
    rig.want(want(10, 2, 6));
    let (sample, revision) = rig.state.next_encode(0).expect("worker starts encoding");
    let item = rig.track.item(sample as usize).expect("item");

    // The seek fills all four slots from the cache while the previous playhead is still being encoded.
    rig.want(want(14, 6, 2));
    rig.state.fill_ready_cached();
    assert_eq!(rig.state.sources[0].ready.len(), 4);
    rig.state.finish_encode(0, revision, sample, item, None);

    assert_eq!(rig.state.sources[0].ready.len(), 4);
    assert_eq!(samples(&rig.pump()), [14, 15, 16, 13, 12, 11, 10, 9, 8]);
    rig.check();
}

#[tokio::test]
async fn a_viewer_reaches_small_samples_past_a_run_of_oversized_cached_items() {
    let env = Env::new();
    // Measuring every item warms the shared cache before the next viewer opens the same file.
    let rig = Rig::boxes(&env, &[1, 20, 20, 20, 20, 20, 20, 20, 20, 1, 1], 1);
    let small = rig.sizes[0];
    assert!(rig.sizes[1] > 2 * small, "the blockers are large");
    let mut viewer = env.service.open_viewer(
        vec![Some(rig.state.sources[0].overlay.clone())],
        rig.timeline.clone(),
        3 * small,
        Admission::Reuse,
    );
    until_ready(&mut viewer, &[0]).await;
    viewer.set_policy(0, 1, shown().0, true);
    viewer.want(want(0, 0, 10));

    let sent = receive(&mut viewer, 3, 11).await;
    assert_eq!(sample_ids(&sent), [0, 9, 10]);
    assert!(sent.evicts.is_empty());
}

#[test]
fn samples_of_mixed_sizes_are_sent_by_rank_and_a_larger_one_evicts_only_worse_ones() {
    let env = Env::new();
    // Small, large, small, large, small.
    let mut rig = Rig::boxes(&env, &[1, 20, 1, 20, 1], 1);
    let (small, large) = (rig.sizes[0], rig.sizes[1]);
    rig.budget_bytes(large + 2 * small);
    rig.policy(0, 1, shown().0.expect("policy"), true);

    rig.want(want(1, 1, 2));
    rig.pump();
    assert_eq!(rig.sent(), [0, 1, 2], "the large sample 3 waits, 0 fits");
    rig.check();

    // Sample 3 is the playhead and outranks everything sent: the worst go until it fits, and 0 comes back.
    rig.want(want(3, 3, 0));
    let moved = rig.pump();
    assert_eq!(evicted(&moved), [0, 1]);
    assert_eq!(rig.sent(), [0, 2, 3]);
    rig.check();
}

#[test]
fn a_sample_larger_than_the_budget_goes_alone_when_nothing_better_is_sent() {
    let env = Env::new();
    let mut rig = Rig::boxes(&env, &[1, 1, 20, 1, 1], 1);
    rig.budget_bytes(2 * rig.sizes[0]);
    assert!(rig.sizes[2] > rig.state.budget);
    rig.policy(0, 1, shown().0.expect("policy"), true);
    rig.want(want(0, 0, 1));
    rig.pump();
    assert_eq!(rig.sent(), [0, 1]);

    // Sample 1 is sent and outranks the large one, which waits while sample 3 goes.
    rig.want(want(1, 0, 2));
    rig.pump();
    assert_eq!(rig.sent(), [1, 3]);
    rig.check();

    // At the playhead the large one outranks what is sent and takes the budget alone.
    rig.want(want(2, 0, 2));
    rig.pump();
    assert_eq!(rig.sent(), [2]);
    rig.check();
}

/// A small deterministic generator, so a failure replays.
struct Walk(u64);

impl Walk {
    fn next(&mut self, below: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % below
    }
}

#[test]
fn a_random_walk_of_wants_policies_reloads_and_late_hand_backs_keeps_the_viewer_and_backend_in_agreement()
 {
    let env = Env::new();
    let mut rig = Rig::sparse(&env, (0..60).filter(|frame| frame % 3 != 1), 60, 2);
    rig.budget(3);
    rig.drop_every = 7;
    let mut walk = Walk(0x9E37_79B9_7F4A_7C15);
    let mut revisions = [1_u32; 2];
    for lane in 0..2 {
        rig.policy(lane, 1, sticky(), true);
    }
    rig.want(want(30, 3, 3));
    for _ in 0..200 {
        match walk.next(10) {
            0 => {
                let lane = walk.next(2) as usize;
                revisions[lane] += 1;
                let matching = if walk.next(2) == 0 { sticky() } else { exact() };
                rig.policy(lane as u16, revisions[lane], matching, walk.next(4) != 0);
            }
            1 if walk.next(4) == 0 => {
                rig.state
                    .finish_load(0, Ok((rig.track.clone(), 100)), &rig.timeline);
            }
            _ => {
                let moved = if walk.next(2) == 0 { want } else { backward };
                rig.want(moved(
                    walk.next(60),
                    walk.next(6) as u32,
                    walk.next(8) as u32,
                ));
            }
        }
        // What the writer dropped on the previous step reaches the overlays only now.
        rig.hand_back();
        rig.pump();
        rig.check();
    }
    rig.hand_back();
    rig.drop_every = 0;
    rig.pump();
    rig.check();
    assert!(rig.dropped.is_empty());
}

#[test]
fn a_time_keyed_file_matches_record_k_to_frame_k_unless_matched_by_time() {
    let env = Env::new();
    let shows = |day: &str, policy: MatchPolicy| -> Vec<u32> {
        let text: String = ["00.000", "00.120", "00.200"]
            .iter()
            .map(|time| {
                format!(
                    "<tt:Frame xmlns:tt=\"http://www.onvif.org/ver10/schema\" UtcTime=\"{day}T00:00:{time}Z\"><tt:Object ObjectId=\"1\"><tt:Appearance><tt:Class><tt:Type Likelihood=\"0.9\">person</tt:Type></tt:Class><tt:Shape><tt:BoundingBox left=\"-0.2\" top=\"0.2\" right=\"0.2\" bottom=\"-0.2\"/></tt:Shape></tt:Appearance></tt:Object></tt:Frame>\n"
                )
            })
            .collect();
        let timeline =
            Timeline::new((0..8).map(|n| MediaTime(n * 40_000)).collect()).expect("timeline");
        let mut rig = Rig::open(
            &env,
            env.overlay(&format!("{day}.xml"), "ONVIF_XML", &text),
            timeline,
            1,
        );
        rig.policy(0, 1, policy, true);
        rig.want(want(4, 4, 4));
        rig.pump();
        (0..8).map(|frame| rig.model.cells[&(0, frame)]).collect()
    };
    let by_frame = MatchPolicy {
        basis: Some(MatchBasis::Frame),
        ..exact()
    };

    // The video starts at 0 and the recording's UTC times do not: matching by frame is the one that works.
    assert_eq!(
        shows("2024-05-01", by_frame),
        [
            0, 1, 2, NONE_CELL, NONE_CELL, NONE_CELL, NONE_CELL, NONE_CELL
        ]
    );
    assert_eq!(shows("2024-05-01", exact()), [NONE_CELL; 8]);
    // A file counting from the epoch lines up by time: sample 1 at 120 ms is frame 3.
    assert_eq!(
        shows("1970-01-01", exact()),
        [
            0, NONE_CELL, NONE_CELL, 1, NONE_CELL, 2, NONE_CELL, NONE_CELL
        ]
    );
}
