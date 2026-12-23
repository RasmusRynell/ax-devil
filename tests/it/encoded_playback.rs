//! End-to-end integration tests for `Wire::Encoded` (shared compressed GOP streaming to WebCodecs clients).

use crate::common::{Backend, Event, fixture};
use api_types::playback::{Direction, FLAG_FLUSH_DECODER, FLAG_KEYFRAME, FLAG_RESET_DECODER};
use ax_devil::access::Policy;
use sessions::{
    CursorOptions,
    session::{Access, Command, Control, Reply},
};
use std::{collections::BTreeSet, sync::Arc};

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

#[tokio::test]
async fn webcodecs_streams_all_bframe_frames_with_reset_on_seek_and_flush_at_eof() {
    let backend = shared_backend().await;
    let video = backend
        .add_with_overlays(&fixture("cfr_h264_gop10_bf2.mp4"), &[])
        .await;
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
        .expect("guest admitted");
    seat.view((*seat.state().presenter).clone(), 1)
        .expect("explore own view");
    let Ok(Reply::Ticket(ticket)) = seat.command(Command::RequestTicket(video.key.clone(), vec![]))
    else {
        panic!("ticket");
    };

    let mut viewer = backend.viewer().await;
    viewer
        .open_webcodecs(&ticket.to_string(), Some(0), Some(vec!["h264".into()]))
        .await;
    let opened = viewer.opened().await;
    assert_eq!(opened.frame_count, 90);
    let encoded = opened.encoded.expect("H.264 stream negotiates WebCodecs");
    assert!(
        encoded.codec.starts_with("avc1."),
        "expected avc1 codec string, got {}",
        encoded.codec
    );
    assert!(
        encoded.description_b64.is_some(),
        "H.264 AVCC requires description_b64"
    );
    assert_eq!(encoded.has_b_frames, 2);

    // Stream all 90 frames across 9 GOPs and verify EOF flush.
    viewer.want(0, 90, 0, Direction::Forward).await;
    let mut seen = BTreeSet::new();
    let mut saw_flush = false;
    let mut keyframes = Vec::new();
    while seen.len() < 90 {
        match viewer.next().await {
            Event::EncodedPacket(pkt) => {
                assert!(!pkt.data.is_empty());
                if pkt.flags & FLAG_KEYFRAME != 0 {
                    keyframes.push(pkt.sequence_id);
                }
                if pkt.flags & FLAG_FLUSH_DECODER != 0 {
                    saw_flush = true;
                }
                seen.insert(pkt.sequence_id);
            }
            Event::Frame(_) => panic!("WebCodecs Own viewer should not receive JPEG frames"),
            _ => {}
        }
    }
    assert_eq!(seen.len(), 90);
    assert!(saw_flush, "EOF packet must carry FLAG_FLUSH_DECODER");
    assert!(
        keyframes.contains(&0) && keyframes.contains(&10),
        "expected GOP keyframes, got {keyframes:?}"
    );

    // Seek backward to frame 25 (inside GOP 20..=29) and verify FLAG_RESET_DECODER on keyframe 20.
    viewer.want(25, 4, 2, Direction::Forward).await;
    let mut saw_reset_kf = false;
    let mut saw_target = false;
    while !saw_target {
        if let Event::EncodedPacket(pkt) = viewer.next().await {
            if pkt.sequence_id == 20 && (pkt.flags & FLAG_RESET_DECODER) != 0 {
                assert_ne!(pkt.flags & FLAG_KEYFRAME, 0, "reset must start on keyframe");
                saw_reset_kf = true;
            }
            if pkt.sequence_id == 25 {
                saw_target = true;
            }
        }
    }
    assert!(
        saw_reset_kf,
        "backward seek must emit FLAG_RESET_DECODER on GOP keyframe 20"
    );

    drop(viewer);
    drop(seat);
}

#[tokio::test]
async fn webcodecs_falls_back_to_jpeg_when_unsupported_or_following() {
    let backend = shared_backend().await;
    let video = backend
        .add_with_overlays(&fixture("cfr_h264_gop10_bf2.mp4"), &[])
        .await;
    video
        .owner
        .command(Command::Control(Control::Share {
            access: Access::Watch,
        }))
        .unwrap();
    let link = video.owner.state().sharing.as_ref().unwrap().link.clone();

    // 1) Client advertising only AV1 for an H.264 video falls back to JPEG (Opened.encoded is None).
    let seat_av1 = backend
        .state
        .sessions
        .join(&link, CursorOptions::default())
        .expect("guest admitted");
    let Ok(Reply::Ticket(ticket_av1)) =
        seat_av1.command(Command::RequestTicket(video.key.clone(), vec![]))
    else {
        panic!("ticket");
    };
    let mut viewer_av1 = backend.viewer().await;
    viewer_av1
        .open_webcodecs(&ticket_av1.to_string(), Some(0), Some(vec!["av1".into()]))
        .await;
    let opened_av1 = viewer_av1.opened().await;
    assert!(
        opened_av1.encoded.is_none(),
        "unsupported codec must fall back to JPEG"
    );
    viewer_av1.want(0, 4, 0, Direction::Forward).await;
    loop {
        match viewer_av1.next().await {
            Event::Frame(f) if f.sequence_id == 0 => break,
            Event::EncodedPacket(_) => panic!("unsupported codec must not receive encoded packets"),
            _ => {}
        }
    }

    // 2) Watch follower (Authority::Follow) advertising H.264 stays strictly frame-gated on JPEG.
    let seat_watch = backend
        .state
        .sessions
        .join(&link, CursorOptions::default())
        .expect("guest admitted");
    let Ok(Reply::Ticket(ticket_watch)) =
        seat_watch.command(Command::RequestTicket(video.key.clone(), vec![]))
    else {
        panic!("ticket");
    };
    let mut viewer_watch = backend.viewer().await;
    viewer_watch
        .open_webcodecs(
            &ticket_watch.to_string(),
            Some(0),
            Some(vec!["h264".into()]),
        )
        .await;
    let _ = viewer_watch.opened().await;
    viewer_watch.want(0, 4, 0, Direction::Forward).await;
    loop {
        match viewer_watch.next().await {
            Event::Frame(f) if f.sequence_id == 0 => break,
            Event::EncodedPacket(_) => {
                panic!("Authority::Follow Watch guest must stay on frame-gated JPEG")
            }
            _ => {}
        }
    }

    drop(viewer_av1);
    drop(viewer_watch);
    drop(seat_av1);
    drop(seat_watch);
}
