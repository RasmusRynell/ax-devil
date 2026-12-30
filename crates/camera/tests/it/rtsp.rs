//! RTSP streams against an in-process fake camera: what arrives, how failures are typed and retried, and what a slow
//! reader costs.

use crate::support;

use std::time::Duration;

use camera::{
    AccessUnit, CaptureTime, ErrorKind, Feed, Head, LiveStream, Reconnect, RtspRoute, Secret,
    Status, StreamRequest, open_stream,
};
use support::fake_rtsp::{
    Behaviour, FIRST_CAPTURE, FRAME_NANOS, FakeRtsp, Fault, GOP, PPS, SPS, frame_index,
    sample_document,
};
use support::fake_vapix::PASSWORD;
use tokio::time::timeout;

pub(crate) const WAIT: Duration = Duration::from_secs(10);
/// Quick retries, so the tests do not wait for backoff.
const QUICK: Reconnect = Reconnect {
    first: Duration::from_millis(20),
    max: Duration::from_millis(50),
    silence: Some(Duration::from_secs(5)),
};

pub(crate) fn request(video: bool, metadata: bool) -> StreamRequest {
    StreamRequest {
        head: Head::FIRST,
        video: video.then_some(None),
        metadata,
        route: RtspRoute::Direct,
        url: None,
        reconnect: QUICK,
    }
}

/// Waits for a status `matches` and returns it.
pub(crate) async fn status_where(
    stream: &mut LiveStream,
    matches: impl Fn(&Status) -> bool,
) -> Status {
    let wait = stream.status.wait_for(|status| matches(status));
    timeout(WAIT, wait)
        .await
        .expect("the status in time")
        .expect("the stream is alive")
        .clone()
}

pub(crate) async fn next_unit(stream: &mut LiveStream) -> AccessUnit {
    timeout(WAIT, stream.video.recv())
        .await
        .expect("a frame in time")
        .expect("the stream is alive")
}

/// Drain queued pictures and require a frame from the first reconnection within one deadline.
pub(crate) async fn recovered_video(stream: &mut LiveStream) {
    let epoch = timeout(WAIT, async {
        loop {
            let unit = stream.video.recv().await.expect("a frame after recovery");
            if unit.epoch != 0 {
                break unit.epoch;
            }
        }
    })
    .await
    .expect("no frame from the new connection");
    assert_eq!(epoch, 1);
}

pub(crate) async fn next_feed<T>(feed: &mut tokio::sync::mpsc::Receiver<Feed<T>>) -> Feed<T> {
    timeout(WAIT, feed.recv())
        .await
        .expect("an item in time")
        .expect("the stream is alive")
}

#[tokio::test]
async fn video_and_metadata_arrive_with_the_cameras_capture_times() {
    let fake = FakeRtsp::start().await;
    let mut stream = open_stream(&fake.camera(), request(true, true));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 0 }).await;

    let mut units = Vec::new();
    for _ in 0..25 {
        units.push(next_unit(&mut stream).await);
    }
    let keyframes: Vec<usize> = (0..units.len()).filter(|&i| units[i].keyframe).collect();
    assert_eq!(keyframes, [0, 10, 20]);
    let sets = [&[0, 0, 0, 1][..], &SPS, &[0, 0, 0, 1], &PPS].concat();
    assert!(
        units[0].data.starts_with(&sets),
        "a keyframe carries its parameter sets"
    );
    assert!(!units[1].data.starts_with(&sets));
    assert_eq!(units[0].codec.codec, camera::VideoCodec::H264);
    assert_eq!(
        units[0].codec.parameter_sets.as_ref(),
        sets,
        "the described parameter sets"
    );
    for (i, unit) in units.iter().enumerate() {
        assert_eq!(unit.epoch, 0);
        assert_eq!(frame_index(&unit.data), u32::try_from(i).unwrap());
        let (CaptureTime(nanos), source) = unit.capture.expect("a capture time");
        assert_eq!(source, camera::CaptureSource::Extension);
        let expected = FIRST_CAPTURE + i64::try_from(i).unwrap() * FRAME_NANOS;
        assert!(
            (nanos - expected).abs() <= 1,
            "frame {i}: {nanos} vs {expected}"
        );
    }

    let Feed::Item(doc) = next_feed(&mut stream.metadata).await else {
        panic!("a document");
    };
    assert_eq!(doc.xml.as_ref(), sample_document().as_slice());
    assert_eq!(doc.capture, Some(CaptureTime(FIRST_CAPTURE)));

    let describe = fake
        .seen()
        .into_iter()
        .find(|r| r.method == "DESCRIBE")
        .expect("DESCRIBE");
    assert!(
        describe.uri.contains("onvifreplayext=1") && describe.uri.contains("analytics=polygon")
    );
    for request in fake.seen() {
        assert!(
            !request.uri.contains('@') && !request.uri.contains(PASSWORD),
            "{request:?}"
        );
    }
    stream.close().await;
}

#[tokio::test]
async fn close_returns_only_after_the_camera_has_been_told_to_tear_down() {
    let fake = FakeRtsp::start().await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 0 }).await;
    let status = stream.status.clone();
    stream.close().await;
    assert!(
        fake.seen().iter().any(|r| r.method == "TEARDOWN"),
        "the TEARDOWN reached the camera before close returned"
    );
    assert_eq!(*status.borrow(), Status::Closed);
}

#[tokio::test]
async fn a_wrong_password_fails_at_once_without_a_retry_and_is_never_shown() {
    let fake = FakeRtsp::start().await;
    let mut camera = fake.camera();
    let login = camera.login.as_mut().expect("a login");
    let wrong = "wrong-pass-9999";
    login.password = Secret::new(wrong);
    let mut stream = open_stream(&camera, request(true, false));
    let status = status_where(&mut stream, |s| matches!(s, Status::Failed(_))).await;
    let Status::Failed(error) = &status else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::LoginRejected);
    for text in [
        format!("{status:?}"),
        format!("{error}"),
        format!("{error:?}"),
        format!("{stream:?}"),
    ] {
        assert!(!text.contains(wrong) && !text.contains(PASSWORD), "{text}");
    }
    support::ended(&mut stream.status).await;
    assert_eq!(fake.connections(), 1, "no retry");
    assert_eq!(stream.stats().reconnects, 0);

    camera.login = None;
    let mut stream = open_stream(&camera, request(true, false));
    let status = status_where(&mut stream, |s| matches!(s, Status::Failed(_))).await;
    assert!(matches!(&status, Status::Failed(e) if e.kind == ErrorKind::LoginRequired));
}

#[tokio::test]
async fn a_login_the_camera_stops_accepting_ends_a_live_stream_at_its_reconnect() {
    let fake = FakeRtsp::with(Behaviour {
        refuse_later: true,
        first_connection: Fault::Drop { after: 30 },
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 0 }).await;
    let status = status_where(&mut stream, |s| matches!(s, Status::Failed(_))).await;
    assert!(matches!(&status, Status::Failed(e) if e.kind == ErrorKind::LoginRejected));
    assert_eq!(fake.connections(), 2, "one reconnect, then no more");
}

#[tokio::test]
async fn a_keepalive_the_camera_refuses_with_401_ends_a_live_stream_without_a_reconnect() {
    support::log::install();
    let fake = FakeRtsp::with(Behaviour {
        refuse_keepalive: true,
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 0 }).await;
    // The camera's 2 s session is kept alive every second; the refusal ends the stream, not the 5 s silence limit.
    let status = status_where(&mut stream, |s| matches!(s, Status::Failed(_))).await;
    assert!(matches!(&status, Status::Failed(e) if e.kind == ErrorKind::LoginRejected));
    assert_eq!(fake.connections(), 1, "no reconnect");
}

#[tokio::test]
async fn a_keepalive_with_a_rotated_nonce_reauthenticates_without_reconnecting() {
    support::log::install();
    let fake = FakeRtsp::with(Behaviour {
        rotate_keepalive_nonce: true,
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 0 }).await;
    // Session timeout is 2 s (keepalive at 1 s, retry with fresh nonce 1 s later). Wait until the camera has seen a
    // keepalive authenticated with the rotated nonce, and confirm the stream never dropped or reconnected.
    timeout(WAIT, async {
        loop {
            let reauthed = fake
                .seen()
                .iter()
                .skip_while(|seen| seen.method != "PLAY")
                .any(|seen| seen.method == "OPTIONS" && seen.authorised);
            if reauthed {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("keepalive retried with rotated nonce");
    assert_eq!(*stream.status.borrow(), Status::Live { epoch: 0 });
    assert_eq!(fake.connections(), 1, "no reconnect");
    stream.close().await;
}

#[tokio::test]
async fn an_unsupported_codec_ends_the_connection_task_without_scheduling_retries() {
    let fake = FakeRtsp::start().await;
    fake.unsupported();
    let mut stream = open_stream(&fake.camera(), request(true, false));
    let status = status_where(&mut stream, |s| matches!(s, Status::Failed(_))).await;
    assert!(matches!(&status, Status::Failed(e) if e.kind == ErrorKind::Unsupported));
    support::ended(&mut stream.status).await;
    assert_eq!(fake.connections(), 1);
}

#[tokio::test]
async fn a_stream_the_camera_does_not_have_yet_is_retried() {
    let fake = FakeRtsp::with(Behaviour {
        first_connection: Fault::Describe { status: 404 },
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    status_where(&mut stream, |s| matches!(s, Status::Reconnecting { .. })).await;
    status_where(&mut stream, |s| matches!(s, Status::Live { .. })).await;
    stream.close().await;
}

#[tokio::test]
async fn a_dropped_connection_comes_back_as_the_next_epoch() {
    let fake = FakeRtsp::with(Behaviour {
        first_connection: Fault::Drop { after: 30 },
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 0 }).await;
    let reconnecting =
        status_where(&mut stream, |s| matches!(s, Status::Reconnecting { .. })).await;
    let Status::Reconnecting { error, .. } = &reconnecting else {
        unreachable!()
    };
    assert_eq!(error.kind, ErrorKind::Lost);
    assert!(!format!("{reconnecting:?}").contains(PASSWORD));
    status_where(&mut stream, |s| *s == Status::Live { epoch: 1 }).await;
    recovered_video(&mut stream).await;
    assert_eq!(stream.stats().reconnects, 1);
    stream.close().await;
    assert_eq!(fake.connections(), 2);
}

#[tokio::test]
async fn a_silent_camera_is_reconnected() {
    let fake = FakeRtsp::with(Behaviour {
        first_connection: Fault::Silent { after: 20 },
        ..Behaviour::default()
    })
    .await;
    let mut request = request(true, false);
    request.reconnect.silence = Some(Duration::from_millis(300));
    let mut stream = open_stream(&fake.camera(), request);
    let reconnecting =
        status_where(&mut stream, |s| matches!(s, Status::Reconnecting { .. })).await;
    assert!(
        matches!(&reconnecting, Status::Reconnecting { error, .. } if error.kind == ErrorKind::Silent)
    );
    status_where(&mut stream, |s| *s == Status::Live { epoch: 1 }).await;
    recovered_video(&mut stream).await;
    stream.close().await;
}

#[tokio::test]
async fn packets_that_make_no_picture_do_not_count_as_video() {
    let fake = FakeRtsp::with(Behaviour {
        first_connection: Fault::Damage { at: 3 },
        ..Behaviour::default()
    })
    .await;
    let mut request = request(true, true);
    request.reconnect.silence = Some(Duration::from_millis(300));
    let mut stream = open_stream(&fake.camera(), request);
    // Healthy metadata and more video packets cannot hide the lack of intact pictures.
    assert!(matches!(next_feed(&mut stream.metadata).await, Feed::Item(doc) if doc.epoch == 0));
    let reconnecting =
        status_where(&mut stream, |s| matches!(s, Status::Reconnecting { .. })).await;
    assert!(
        matches!(&reconnecting, Status::Reconnecting { error, .. } if error.kind == ErrorKind::Silent)
    );
    recovered_video(&mut stream).await;
    timeout(WAIT, async {
        while let Some(Feed::Item(doc)) = stream.metadata.recv().await {
            if doc.epoch != 0 {
                assert_eq!(doc.epoch, 1);
                return;
            }
        }
        panic!("metadata ended or had a gap");
    })
    .await
    .expect("no metadata from the new connection");
    stream.close().await;
}

#[tokio::test]
async fn a_slow_reader_loses_video_up_to_the_next_keyframe_and_is_told_how_many() {
    const BURST: u32 = 150;
    let fake = FakeRtsp::with(Behaviour {
        burst: BURST,
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(true, false));
    timeout(WAIT, async {
        while stream.stats().video_dropped == 0
            || stream.video.len() as u64 + stream.stats().video_dropped < u64::from(BURST)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the burst did not overflow the video queue");
    let mut queued = 0;
    while let Ok(unit) = stream.video.try_recv() {
        assert_eq!(
            frame_index(&unit.data),
            queued,
            "the queue preserves the start, in order"
        );
        queued += 1;
    }
    assert!(queued > 0);
    let next = next_unit(&mut stream).await;
    assert!(
        next.keyframe,
        "after a drop, the next frame delivered is a keyframe"
    );
    assert!(frame_index(&next.data).is_multiple_of(GOP));
    assert_eq!(
        u64::from(frame_index(&next.data)),
        u64::from(queued) + stream.stats().video_dropped
    );
    stream.close().await;
}

#[tokio::test]
async fn a_slow_reader_gets_a_gap_instead_of_silently_missing_metadata() {
    let fake = FakeRtsp::with(Behaviour {
        interval: Duration::from_millis(1),
        ..Behaviour::default()
    })
    .await;
    let mut stream = open_stream(&fake.camera(), request(false, true));
    timeout(WAIT, async {
        while stream.stats().feed_lost == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let lost = stream.stats().feed_lost;
        assert!(matches!(stream.metadata.recv().await, Some(Feed::Item(_))));
        loop {
            if let Feed::Gap { lost: gap } = stream.metadata.recv().await.expect("metadata") {
                assert!(gap >= lost && gap <= stream.stats().feed_lost);
                break;
            }
        }
        assert!(matches!(stream.metadata.recv().await, Some(Feed::Item(_))));
    })
    .await
    .expect("no gap followed by fresh metadata");
    stream.close().await;
}
