//! Compressed WebCodecs playback and JPEG fallback through the real sharing socket.

use crate::common::{Backend, Event, Viewer, fixture};
use api_types::playback::{
    ClientMessage, Direction, FLAG_FLUSH_DECODER, FLAG_KEYFRAME, FLAG_LAST_FRAME,
    FLAG_RESET_DECODER, LAYOUT_JPEG,
};
use ax_devil::access::Policy;
use sessions::{
    CursorOptions,
    session::{Access, Command, Control, Reply},
};
use std::sync::Arc;

async fn shared_backend() -> Backend {
    Backend::start_with(
        false,
        ax_devil::plugins::Plugins::fixed(handlers::Handlers::built_in()),
        |state| {
            state.policy = Arc::new(Policy::shared(None));
        },
    )
    .await
}

async fn packets_to_flush(viewer: &mut Viewer, times: &[f64], reset: bool) -> Vec<u64> {
    let mut ids = Vec::new();
    loop {
        let Event::EncodedPacket(packet) = viewer.next().await else {
            panic!("expected a compressed packet after {ids:?}");
        };
        let id = packet.sequence_id;
        assert!(!packet.data.is_empty());
        assert_eq!(packet.timestamp_us as f64, times[id as usize]);
        assert_eq!(
            packet.flags & FLAG_LAST_FRAME != 0,
            id + 1 == times.len() as u64
        );
        if ids.is_empty() {
            assert_ne!(packet.flags & FLAG_KEYFRAME, 0);
        }
        assert_eq!(
            packet.flags & FLAG_RESET_DECODER != 0,
            ids.is_empty() && reset
        );
        ids.push(id);
        if packet.flags & FLAG_FLUSH_DECODER != 0 {
            return ids;
        }
    }
}

async fn expect_jpeg(viewer: &mut Viewer, id: u64) {
    let Event::Frame(frame) = viewer.next().await else {
        panic!("expected JPEG frame {id}");
    };
    assert_eq!((frame.layout, frame.sequence_id), (LAYOUT_JPEG, id));
}

#[tokio::test]
async fn open_gop_references_are_repeated_only_after_a_flush() {
    let backend = shared_backend().await;
    let video = backend.add(&fixture("open_gop_h264.mkv")).await;
    let mut viewer = backend.viewer().await;
    viewer
        .open_webcodecs(&video.ticket(), Some(0), Some(vec!["h264".into()]))
        .await;
    let opened = viewer.opened().await;
    assert_eq!(opened.frame_count, 90);
    viewer.want(0, 89, 0, Direction::Forward).await;
    let mut ids = packets_to_flush(&mut viewer, &opened.times, false).await;
    // The following keyframe decodes before the previous group's final B-frame.
    assert!(ids.windows(3).any(|run| run == [30, 29, 34]));
    assert!(ids.windows(3).any(|run| run == [60, 59, 64]));
    ids.sort_unstable();
    assert_eq!(ids, (0..90).collect::<Vec<_>>());

    viewer.want(29, 0, 0, Direction::Forward).await;
    let before = packets_to_flush(&mut viewer, &opened.times, true).await;
    assert!(before.ends_with(&[30, 29]));
    viewer.want(30, 29, 0, Direction::Forward).await;
    let after = packets_to_flush(&mut viewer, &opened.times, false).await;
    assert_eq!(after[0], 30, "WebCodecs needs a fresh keyframe after flush");
    assert!(after.ends_with(&[60, 59]));
}

#[tokio::test]
async fn resets_cover_the_retained_window_and_fallback_serves_the_outstanding_want() {
    let backend = shared_backend().await;
    let video = backend.add(&fixture("cfr_h264_gop10_bf2.mp4")).await;
    video
        .owner
        .command(Command::Control(Control::Share {
            access: Access::Explore,
        }))
        .unwrap();
    let link = video.owner.state().sharing.as_ref().unwrap().link.clone();
    let seat = backend
        .state
        .sessions
        .join(&link, CursorOptions::default())
        .unwrap();
    seat.view((*seat.state().presenter).clone(), 1).unwrap();
    let Ok(Reply::Ticket(ticket)) = seat.command(Command::RequestTicket(video.key.clone(), vec![]))
    else {
        panic!("ticket");
    };
    let mut viewer = backend.viewer().await;
    viewer
        .open_webcodecs(&ticket.to_string(), Some(0), Some(vec!["h264".into()]))
        .await;
    let opened = viewer.opened().await;
    let encoded = opened.encoded.expect("H.264 stream negotiates WebCodecs");
    assert!(encoded.codec.starts_with("avc1."));
    assert!(encoded.description_b64.is_some());
    assert_eq!(encoded.has_b_frames, 2);

    viewer.want(8, 31, 8, Direction::Forward).await;
    let first = packets_to_flush(&mut viewer, &opened.times, false).await;
    assert_eq!(first.len(), 40);
    // Expanding back from 38 to 39 resets queued output, including the still wanted playhead at 8.
    viewer.want(8, 30, 8, Direction::Forward).await;
    viewer.want(8, 31, 8, Direction::Forward).await;
    assert_eq!(
        packets_to_flush(&mut viewer, &opened.times, true).await,
        first
    );

    viewer.want(29, 0, 0, Direction::Forward).await;
    let seek = packets_to_flush(&mut viewer, &opened.times, true).await;
    assert_eq!(seek[0], 20);
    assert!(seek.contains(&29));
    seat.command(Command::Follow).unwrap();
    expect_jpeg(&mut viewer, 4).await;
    seat.view((*seat.state().presenter).clone(), 2).unwrap();
    assert_eq!(
        packets_to_flush(&mut viewer, &opened.times, true).await,
        seek
    );

    viewer.send(&ClientMessage::FallbackToJpeg).await;
    expect_jpeg(&mut viewer, 29).await;
    viewer.want(70, 0, 0, Direction::Forward).await;
    expect_jpeg(&mut viewer, 70).await;
}

#[tokio::test]
async fn unsupported_codecs_and_watch_followers_receive_jpeg() {
    let backend = shared_backend().await;
    let video = backend.add(&fixture("cfr_h264_gop10_bf2.mp4")).await;
    let mut viewer = backend.viewer().await;
    viewer
        .open_webcodecs(&video.ticket(), Some(0), Some(vec!["av1".into()]))
        .await;
    assert!(viewer.opened().await.encoded.is_none());
    expect_jpeg(&mut viewer, 0).await;

    video
        .owner
        .command(Command::Control(Control::Share {
            access: Access::Watch,
        }))
        .unwrap();
    let link = video.owner.state().sharing.as_ref().unwrap().link.clone();
    let seat = backend
        .state
        .sessions
        .join(&link, CursorOptions::default())
        .unwrap();
    let Ok(Reply::Ticket(ticket)) = seat.command(Command::RequestTicket(video.key.clone(), vec![]))
    else {
        panic!("ticket");
    };
    let mut watcher = backend.viewer().await;
    watcher
        .open_webcodecs(&ticket.to_string(), Some(0), Some(vec!["h264".into()]))
        .await;
    watcher.opened().await;
    expect_jpeg(&mut watcher, 0).await;
}
