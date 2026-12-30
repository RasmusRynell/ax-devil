//! Pictures and overlay maps at the live viewer boundary.

use super::{delivering, frame, luma, rig};
use crate::fake::{content, doc, held_back, rtsp, unit};
use camera::Status;
use foundation::MediaTime;
use overlays::NONE_CELL;

#[tokio::test]
async fn a_frame_is_paired_with_the_overlay_sample_of_its_capture_time() {
    let rig = rig();
    let mut viewer = rig.open(&content("cam", rtsp())).await;
    let video = rig.fake.videos()[0].clone();
    let docs = video.docs.clone().expect("metadata was asked for");
    video.status.send(Status::Live { epoch: 1 }).unwrap();

    // The frame at 1 ms waits for the overlay to pass it, and gets the sample at 1 ms with its item.
    delivering(&mut viewer, &docs, doc(1, "1000")).await;
    video.units.send(unit(1, Some(1_000), 20)).await.unwrap();
    docs.send(doc(1, "2000")).await.unwrap();
    let shown = frame(&mut viewer).await;
    let out = shown.out.as_ref().unwrap();
    assert_eq!((luma(&shown), out.map.samples.clone()), (20, vec![0]));
    assert_eq!(out.items.len(), 1);
    assert_eq!(shown.frame.id().timestamp, MediaTime(1_000));
    assert_eq!(
        shown.frame.id().sequence_id,
        1,
        "the first picture shown is frame 1"
    );
    assert_eq!(out.map.first, shown.frame.id().sequence_id);

    // Only the sample the viewer was sent can be inspected, not another one of the same snapshot.
    let revision = viewer.lane_ready().unwrap().data_revision;
    assert!(viewer.inspect_target(0, revision, 0).is_some());
    assert!(viewer.inspect_target(0, revision, 1).is_none());

    // A frame far from every sample has no cell.
    video.units.send(unit(1, Some(500_000), 21)).await.unwrap();
    docs.send(doc(1, "600000 empty")).await.unwrap();
    docs.send(doc(1, "700000")).await.unwrap();
    let shown = frame(&mut viewer).await;
    assert_eq!(
        (luma(&shown), shown.out.unwrap().map.samples),
        (21, vec![NONE_CELL])
    );
}

#[tokio::test]
async fn reordered_pictures_keep_their_capture_samples_and_advance_the_viewers_map_window() {
    let rig = rig();
    let mut viewer = rig.open(&content("cam", rtsp())).await;
    let video = rig.fake.videos()[0].clone();
    let docs = video.docs.clone().expect("metadata was asked for");
    video.status.send(Status::Live { epoch: 1 }).unwrap();

    // The decoder returns access units 1, 3, 4, 2. A viewer has retired the first three maps
    // by the time the delayed picture arrives, and still needs its own overlay.
    delivering(&mut viewer, &docs, doc(1, "1000")).await;
    for time in ["2000", "3000", "4000", "5000", "6000"] {
        docs.send(doc(1, time)).await.unwrap();
    }
    let mut previous = 0;
    for (sample, unit) in [
        unit(1, Some(1_000), 20),
        unit(1, Some(2_000), 21),
        unit(1, Some(3_000), 22),
        held_back(1, 5_000, 24),
    ]
    .into_iter()
    .enumerate()
    {
        if sample == 1 {
            video.units.send(held_back(1, 4_000, 23)).await.unwrap();
        }
        video.units.send(unit).await.unwrap();
        let shown = frame(&mut viewer).await;
        let id = shown.frame.id();
        let out = shown.out.as_ref().unwrap();
        assert!(id.sequence_id > previous);
        previous = id.sequence_id;
        assert_eq!(out.map.first, id.sequence_id);
        assert_eq!(id.timestamp, MediaTime((sample as i64 + 1) * 1_000));
        assert_eq!(luma(&shown), 20 + sample as u8);
        assert_eq!(out.map.samples, vec![sample as u32]);
        let revision = viewer.lane_ready().unwrap().data_revision;
        assert!(viewer.inspect_target(0, revision, sample as u32).is_some());
    }
}
