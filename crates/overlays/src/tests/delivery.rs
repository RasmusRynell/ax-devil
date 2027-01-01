//! Which maps and samples are sent, in which order, and when again.

use std::fs;

use foundation::{CancelToken, MediaTime};
use scene::matching::MatchPolicy;
use scene_store::TrackRead;

use super::statuses::onvif_at;
use super::viewer_model::{Rig, evicted, samples};
use super::{Env, cells, receive, sample_ids, shown, timeline, until_ready, want};
use crate::{OverlayEvent, ViewerOverlays};

/// A viewer of one MOT file with a box in each of `frames`, ready, with lane 0 subscribed.
async fn shown_viewer(env: &Env, frames: u64) -> ViewerOverlays {
    let mut viewer = env.open(vec![Some(env.mot("a.txt", 0..frames))], frames);
    until_ready(&mut viewer, &[0]).await;
    viewer.set_policy(0, 1, shown().0, true);
    viewer
}

#[test]
fn an_unsubscribed_lane_gets_nothing() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..10, 10, 1);
    rig.want(want(5, 2, 2));
    let no_data =
        |event: &OverlayEvent| !matches!(event, OverlayEvent::Map(_) | OverlayEvent::Sample(_));
    assert!(rig.pump().iter().all(no_data));
    assert_eq!(rig.model.window, Some(3..=7));

    rig.policy(0, 1, MatchPolicy::default(), true);
    assert_eq!(samples(&rig.pump()), [5, 6, 7, 4, 3]);
    rig.policy(0, 2, MatchPolicy::default(), false);
    let hidden = rig.pump();
    assert!(hidden.iter().all(no_data));
    assert_eq!(evicted(&hidden), [3, 4, 5, 6, 7]);
}

#[tokio::test]
async fn runs_cover_the_data_window_once_inside_chunks_and_samples_go_nearest_first() {
    let env = Env::new();
    let mut viewer = shown_viewer(&env, 600).await;
    viewer.want(want(300, 100, 400));

    let sent = receive(&mut viewer, 400, 400).await;

    assert_eq!(sent.windows, [(200, 599)], "clamped to the video");
    let found = cells(&sent, 0);
    let frames: Vec<u64> = found.iter().map(|&(frame, _)| frame).collect();
    assert_eq!(frames, (200..600).collect::<Vec<_>>(), "each frame once");
    assert!(
        found
            .iter()
            .all(|&(frame, sample)| u64::from(sample) == frame)
    );
    for run in &sent.maps {
        let last = run.first + run.samples.len() as u64 - 1;
        assert!(run.samples.len() <= 256 && run.first / 256 == last / 256);
        assert_eq!((run.policy_revision, run.data_revision), (1, 1));
        assert_eq!(run.kinds.len(), run.samples.len());
    }
    assert_eq!(
        (sent.maps[0].first, sent.maps[0].samples.len()),
        (256, 256),
        "the run of the playhead's chunk goes first"
    );
    assert_eq!(sent.order[0], "map", "maps go before samples at equal rank");
    // The playhead, then ahead, nearest first, then behind.
    let expected: Vec<u64> = std::iter::once(300)
        .chain(301..600)
        .chain((200..300).rev())
        .collect();
    assert_eq!(sample_ids(&sent), expected);
}

#[tokio::test]
async fn a_sample_tells_its_time_on_the_video_clock_and_the_frame_number_only_a_frame_keyed_file_has()
 {
    let env = Env::new();
    let video = timeline(20);

    let mut by_frame = env.open(vec![Some(env.mot("a.txt", [2, 5]))], 20);
    until_ready(&mut by_frame, &[0]).await;
    by_frame.set_policy(0, 1, shown().0, true);
    by_frame.want(want(5, 5, 5));
    let sent = receive(&mut by_frame, 2, 11).await;
    let item = sent.samples.iter().find(|item| item.sample == 1);
    let item = item.expect("the second box was sent");
    assert_eq!(item.frame_number, Some(5));
    assert_eq!(
        item.time,
        video.time(5),
        "the time of its frame in the video"
    );

    let overlay = env.overlay("b.xml", "ONVIF_XML", &onvif_at([0, 99_000, 400_000]));
    let mut by_time = env.open(vec![Some(overlay)], 20);
    until_ready(&mut by_time, &[0]).await;
    by_time.set_policy(0, 1, shown().0, true);
    by_time.want(want(3, 3, 3));
    let sent = receive(&mut by_time, 2, 7).await;
    let item = sent.samples.iter().find(|item| item.sample == 1);
    let item = item.expect("the second record was sent");
    assert_eq!(item.frame_number, None);
    assert_eq!(item.frame, 3);
    assert_eq!(item.time, Some(MediaTime(99_000)), "its own timestamp");
}

#[test]
fn data_goes_only_up_to_the_rank_of_the_waiting_frame_and_wins_ties() {
    let env = Env::new();
    let mut rig = Rig::new(&env, 0..20, 20, 1);
    rig.policy(0, 1, MatchPolicy::default(), true);
    rig.pump();
    rig.want(want(10, 2, 2));
    rig.state.fill_ready_cached();
    let mut next = |rank| rig.state.pull(Some(rank), &rig.timeline);

    // A frame at the playhead waits: the window is told whatever the rank, and the playhead's map and sample tie
    // with the frame and go first.
    assert!(matches!(
        next((0, 0)),
        Some(OverlayEvent::Window { first: 8, last: 12 })
    ));
    let Some(OverlayEvent::Map(run)) = next((0, 0)) else {
        panic!("the map ties with the frame");
    };
    assert_eq!((run.first, run.samples.len(), run.frame), (8, 5, 10));
    let Some(OverlayEvent::Sample(item)) = next((0, 0)) else {
        panic!("the sample ties with the frame");
    };
    assert_eq!((item.sample, item.frame), (10, 10));
    assert!(next((0, 0)).is_none());

    // One frame ahead is next; further data waits for the frames before it.
    let Some(OverlayEvent::Sample(item)) = next((1, 1)) else {
        panic!("the next sample ties with the frame one ahead");
    };
    assert_eq!(item.sample, 11);
    assert!(next((1, 1)).is_none());
}

#[tokio::test]
async fn a_sample_that_leaves_the_window_and_returns_is_sent_again_with_its_map() {
    let env = Env::new();
    let mut viewer = shown_viewer(&env, 20).await;
    viewer.want(want(10, 2, 2));
    let first = receive(&mut viewer, 5, 5).await;
    assert_eq!(sample_ids(&first), [10, 11, 12, 9, 8]);

    // One step on: only what enters the window is new.
    viewer.want(want(11, 2, 2));
    let stepped = receive(&mut viewer, 1, 1).await;
    assert_eq!(sample_ids(&stepped), [13]);
    assert_eq!(cells(&stepped, 0), [(13, 13)]);
    assert_eq!(
        stepped.evicts,
        [(0, vec![8])],
        "the sample that left is evicted"
    );

    // Away and back.
    viewer.want(want(19, 2, 0));
    assert_eq!(sample_ids(&receive(&mut viewer, 3, 3).await), [19, 18, 17]);
    viewer.want(want(10, 2, 2));
    let back = receive(&mut viewer, 5, 5).await;
    assert_eq!(sample_ids(&back), [10, 11, 12, 9, 8]);
    assert_eq!(cells(&back, 0).len(), 5, "the maps are sent again too");
}

#[tokio::test]
async fn lanes_on_one_file_share_a_source_and_a_policy_change_resends_only_its_maps() {
    let env = Env::new();
    let overlay = env.mot("a.txt", 0..10);
    let mut viewer = env.open(vec![Some(overlay.clone()), Some(overlay)], 10);
    assert_eq!(viewer.lane_sources(), [Some(0), Some(0)]);
    until_ready(&mut viewer, &[0, 1]).await;
    viewer.want(want(4, 1, 2));
    viewer.set_policy(0, 1, shown().0, true);
    viewer.set_policy(1, 1, shown().0, true);

    let sent = receive(&mut viewer, 4, 8).await;

    assert_eq!(
        sample_ids(&sent),
        [4, 5, 6, 3],
        "one source, each sample once"
    );
    assert_eq!(cells(&sent, 0), cells(&sent, 1));
    assert_eq!(cells(&sent, 0).len(), 4);

    // The viewer keeps its samples until told otherwise: only the maps go again, under the new revision.
    viewer.set_policy(1, 2, shown().0, true);
    let again = receive(&mut viewer, 0, 4).await;
    assert!(again.samples.is_empty() && again.evicts.is_empty());
    assert_eq!(cells(&again, 1), cells(&sent, 1));
    assert!(
        again
            .maps
            .iter()
            .all(|run| run.lane == 1 && run.policy_revision == 2)
    );

    // Hiding one lane changes nothing for the other, and the window moves on: only what enters is sent.
    viewer.set_policy(1, 3, shown().0, false);
    viewer.want(want(5, 1, 2));
    let moved = receive(&mut viewer, 1, 1).await;
    assert_eq!(sample_ids(&moved), [7]);
    assert_eq!(moved.evicts, [(0, vec![3])]);
}

#[tokio::test]
async fn data_the_consumer_did_not_deliver_comes_again_while_the_window_holds_it() {
    let env = Env::new();
    let mut viewer = shown_viewer(&env, 20).await;
    viewer.want(want(10, 2, 2));
    let sent = receive(&mut viewer, 5, 5).await;
    assert_eq!(sample_ids(&sent), [10, 11, 12, 9, 8]);

    // The writer dropped the map run and the sample of the playhead: the run's frames come again, the sample too,
    // and no other.
    viewer.undelivered(&OverlayEvent::Map(sent.maps[0].clone()));
    viewer.undelivered(&OverlayEvent::Sample(sent.samples[0].clone()));
    let again = receive(&mut viewer, 1, 5).await;
    assert_eq!(cells(&again, 0), cells(&sent, 0));
    assert_eq!(sample_ids(&again), [10]);

    // The undelivered resend leaves the window before eviction. Only the other four were held.
    viewer.want(want(19, 0, 0));
    viewer.undelivered(&OverlayEvent::Sample(again.samples[0].clone()));
    let moved = receive(&mut viewer, 1, 1).await;
    assert_eq!(sample_ids(&moved), [19]);
    assert_eq!(moved.evicts, [(0, vec![8, 9, 11, 12])]);
}

#[tokio::test]
async fn an_unreadable_sample_goes_as_an_empty_item_with_a_problem_for_each_lane() {
    let env = Env::caching();
    let overlay = env.mot("a.txt", 0..5);
    let empty = env
        .tracks
        .registry
        .open(&overlay, &CancelToken::new())
        .expect("opens")
        .empty_item();
    let artifact = fs::read_dir(env.path("cache/scenes"))
        .expect("artifacts")
        .next()
        .expect("one artifact")
        .expect("entry")
        .path();
    let mut bytes = fs::read(&artifact).expect("read");
    bytes[10] ^= 0xFF;
    fs::write(&artifact, bytes).expect("damage");
    let mut viewer = env.open(vec![Some(overlay.clone()), Some(overlay)], 5);
    until_ready(&mut viewer, &[0, 1]).await;
    viewer.want(want(0, 0, 4));
    viewer.set_policy(0, 1, shown().0, true);
    viewer.set_policy(1, 1, shown().0, true);

    let sent = receive(&mut viewer, 5, 10).await;

    assert_eq!(sample_ids(&sent), [0, 1, 2, 3, 4]);
    assert_eq!(sent.samples[0].item, empty);
    assert_ne!(sent.samples[1].item, empty);
    let lanes: Vec<u16> = sent.problems.iter().map(|(lane, _)| *lane).collect();
    assert_eq!(lanes, [0, 1]);
    assert!(
        sent.problems[0].1.contains("damaged"),
        "{:?}",
        sent.problems
    );
}
