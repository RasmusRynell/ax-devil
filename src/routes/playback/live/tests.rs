//! The live socket, through a fake feed: what a follower and a holder are told, and what each may change.

use super::*;
use api_types::{
    inspect::InspectionWire,
    live::LiveAction,
    playback::{AppearancesWire, KIND_FRAME_MAP, KIND_SAMPLE, KIND_VIDEO_FRAME, LaneStatusWire},
};
use camera::Status;
use handlers::Handlers;
use live::{
    LiveSources,
    fake::{FakeConnector, Hold, TestDecoder, content, doc, matching, rtsp, unit},
};
use playback::{Authority, ClockIntent, Priority};
use scene_store::Admission;
use std::{pin::Pin, sync::Arc, time::Duration};
use tokio::sync::mpsc;

fn follower() -> Authority {
    Authority::Follow {
        intent: ClockIntent {
            frame: 0,
            playing: false,
            speed_centi: 100,
            at_us: 0,
        },
    }
}

/// A live stream with a one-message outbox. The test drives both ends so it can also stop reading.
struct Socket {
    fake: FakeConnector,
    commands: mpsc::UnboundedSender<Result<Message, axum::Error>>,
    replies: mpsc::Receiver<Outgoing>,
    serving: Pin<Box<dyn Future<Output = Flow<()>>>>,
}

impl Socket {
    async fn new(admission: Admission, gate: Gate, overlay: LiveOverlay) -> Self {
        let fake = FakeConnector::default();
        let decoder = TestDecoder(Arc::new(Hold::default()));
        let handlers = Handlers::built_in().with_decoders([Arc::new(decoder) as _]);
        let sources = LiveSources::new(Arc::new(fake.clone()));
        let content = content("cam", overlay);
        let viewer = sources
            .open(&content, &handlers, matching(), admission)
            .await
            .unwrap();
        let (outbox, replies) = mpsc::channel(1);
        let (commands, from_client) = mpsc::unbounded_channel();
        let serving = Box::pin(async move {
            let mut incoming = Box::pin(futures_util::stream::unfold(
                from_client,
                |mut from| async move { Some((from.recv().await?, from)) },
            ));
            let (_stop, mut closing) = watch::channel(false);
            stream(
                viewer,
                Setup {
                    overlay: &content.overlay,
                    matching: Some(matching()),
                    library: &Library::built_in(),
                    audience: Audience {
                        host_details: admission == Admission::Compute,
                    },
                    session: sessions::SessionId::generate(),
                    wire: Wire::Raw,
                },
                &mut incoming,
                &outbox,
                &mut closing,
                gate,
            )
            .await
        });
        Self {
            fake,
            commands,
            replies,
            serving,
        }
    }

    fn send(&self, command: ClientMessage) {
        self.commands
            .send(Ok(Message::text(serde_json::to_string(&command).unwrap())))
            .unwrap();
    }

    fn appearances(&self, request: u32) {
        self.send(ClientMessage::Appearances(AppearancesWire {
            lane: 0,
            request,
            entity: "1".into(),
        }));
    }

    async fn next(&mut self) -> Outgoing {
        tokio::select! {
            _ = &mut self.serving => panic!("the stream ended"),
            message = tokio::time::timeout(Duration::from_secs(5), self.replies.recv()) => {
                message.expect("a reply in time").expect("the outbox is open")
            }
        }
    }

    async fn message(&mut self) -> ServerMessage {
        let Message::Text(body) = self.next().await.message else {
            panic!("expected a text reply");
        };
        serde_json::from_str(&body).unwrap()
    }

    async fn opening(&mut self) -> LaneStatusWire {
        let ServerMessage::LiveOpened(opened) = self.message().await else {
            panic!("expected the live opening");
        };
        assert_eq!(opened.lane.source, Some(0));
        let ServerMessage::LaneStatus { lane: 0, status } = self.message().await else {
            panic!("expected the live lane's status");
        };
        assert!(matches!(self.message().await, ServerMessage::LiveStatus(_)));
        status
    }

    async fn binary_kind(&mut self) -> u8 {
        loop {
            if let Message::Binary(bytes) = self.next().await.message {
                return bytes[5];
            }
        }
    }

    /// Drive the server with the outbox full, without allowing the writer to make room.
    async fn without_reading(&mut self) {
        tokio::select! {
            biased;
            _ = &mut self.serving => panic!("the stream ended"),
            () = tokio::task::yield_now() => {}
        }
    }
}

#[tokio::test]
async fn a_follower_receives_the_frame_and_overlay_but_only_currently_permitted_details() {
    let (_holder, authority) = watch::channel(follower());
    let (permit, allowed) = watch::channel(true);
    let gate = Gate::new(authority, || 0).with_inspection(Arc::new(move || *allowed.borrow()));
    let overlay = LiveOverlay::Rtsp {
        handler: "ONVIF_XML".into(),
    };
    let mut socket = Socket::new(Admission::Reuse, gate.clone(), overlay).await;
    assert!(matches!(
        socket.opening().await,
        LaneStatusWire::Ready { .. }
    ));
    let video = socket.fake.videos()[0].clone();
    let docs = video.docs.clone().unwrap();
    video.status.send(Status::Live { epoch: 1 }).unwrap();
    socket.send(ClientMessage::LanePolicy {
        lane: 0,
        revision: 1,
        policy: policy_wire(&matching()),
        subscribed: true,
    });
    // A follower's own pause must not stop delivery.
    socket.send(ClientMessage::Live {
        action: api_types::live::LiveAction::Pause,
    });
    // The fixture starts with obj-1 at midnight UTC on 2024-01-01. The next frame seals it.
    let frames = include_str!("../../../../fixtures/decoders/onvif_xml/frames.xml");
    for frame in frames
        .lines()
        .filter(|line| !line.trim().is_empty())
        .take(2)
    {
        docs.send(doc(1, frame)).await.unwrap();
    }
    loop {
        if let ServerMessage::LiveStatus(status) = socket.message().await
            && status.overlay == Some(api_types::live::LiveFeedStatus::Live)
            && !status.waiting
        {
            break;
        }
    }
    video
        .units
        .send(unit(1, Some(1_704_067_200_000_000), 20))
        .await
        .unwrap();
    for kind in [KIND_SAMPLE, KIND_VIDEO_FRAME, KIND_FRAME_MAP] {
        assert_eq!(socket.binary_kind().await, kind);
    }
    for (request, allowed_at_send) in [(0, true), (1, false)] {
        socket.send(ClientMessage::Inspect {
            request,
            source: 0,
            data_revision: 0,
            sample: 0,
            entity: "obj-1".into(),
        });
        let queued = loop {
            let queued = socket.next().await;
            if let Message::Text(body) = &queued.message
                && let Ok(ServerMessage::Inspected { inspection, .. }) = serde_json::from_str(body)
            {
                assert!(
                    matches!(inspection, InspectionWire::Found { .. }),
                    "{inspection:?}"
                );
                break queued;
            }
        };
        // Both lookups succeeded. Only the second loses permission while in the writer's queue.
        permit.send(allowed_at_send).unwrap();
        let Some(Message::Text(answer)) = super::super::resolve_outgoing(&gate, queued) else {
            panic!("expected an inspection answer");
        };
        let ServerMessage::Inspected { inspection, .. } = serde_json::from_str(&answer).unwrap()
        else {
            panic!("expected an inspection answer");
        };
        if allowed_at_send {
            assert!(matches!(inspection, InspectionWire::Found { .. }));
        } else {
            assert_eq!(inspection, InspectionWire::Unavailable);
        }
    }
}

#[tokio::test]
async fn a_pause_after_retry_still_applies_when_the_writer_is_blocked() {
    let (_holder, authority) = watch::channel(Authority::Own {
        priority: Priority::High,
    });
    let mut socket = Socket::new(Admission::Compute, Gate::new(authority, || 0), rtsp()).await;
    socket.opening().await;
    socket.appearances(0);
    socket.appearances(1);
    socket.without_reading().await;
    for action in [LiveAction::Retry, LiveAction::Pause] {
        socket.send(ClientMessage::Live { action });
    }
    socket.appearances(2);
    socket.without_reading().await;
    while !matches!(
        socket.message().await,
        ServerMessage::File { request: 2, .. }
    ) {}
    let video = socket.fake.videos()[0].clone();
    let docs = video.docs.as_ref().unwrap();
    video.status.send(Status::Live { epoch: 1 }).unwrap();
    docs.send(doc(1, "1000 events")).await.unwrap();
    docs.send(doc(1, "2000")).await.unwrap();
    video.units.send(unit(1, Some(1_000), 20)).await.unwrap();
    // The frame would precede its events. A paused viewer receives only the events.
    while !matches!(socket.message().await, ServerMessage::LiveEvents(_)) {}
}

#[tokio::test]
async fn a_guest_without_a_built_lane_resumes_video_when_following_even_with_a_full_outbox() {
    let (holder, authority) = watch::channel(Authority::Own {
        priority: Priority::Low,
    });
    let mut socket = Socket::new(Admission::Reuse, Gate::new(authority, || 0), rtsp()).await;
    let LaneStatusWire::Failed(error) = socket.opening().await else {
        panic!("live plugin data has no stored result");
    };
    assert_eq!(error.code, ErrorCode::NotBuilt);
    socket.send(ClientMessage::Live {
        action: api_types::live::LiveAction::Pause,
    });
    socket.appearances(0);
    socket.appearances(1);
    socket.without_reading().await;
    holder.send(follower()).unwrap();
    socket.without_reading().await;
    // The second reply can now be sent. Both requests came after the pause.
    while !matches!(
        socket.message().await,
        ServerMessage::File { request: 1, .. }
    ) {}
    let video = socket.fake.videos()[0].clone();
    video.status.send(Status::Live { epoch: 1 }).unwrap();
    video.units.send(unit(1, Some(1_000), 20)).await.unwrap();
    assert_eq!(socket.binary_kind().await, KIND_VIDEO_FRAME);
}

#[tokio::test]
async fn a_viewer_that_asks_without_reading_is_cut_off_instead_of_growing_the_backlog() {
    let (_holder, authority) = watch::channel(Authority::Own {
        priority: Priority::High,
    });
    let socket = Socket::new(Admission::Compute, Gate::new(authority, || 0), rtsp()).await;
    for request in 0..=MAX_NOTICES as u32 {
        socket.appearances(request);
    }
    let ended = tokio::time::timeout(Duration::from_secs(5), socket.serving)
        .await
        .expect("the session ended");
    assert!(matches!(ended, Err(End::Failed(error)) if error.code == ErrorCode::ProtocolViolation));
}
