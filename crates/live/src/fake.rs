//! Doubles for the tests: a connector that serves what a test pushes into it, a codec that needs no FFmpeg, and an
//! overlay handler whose decoder a test can hold up.

use std::{
    collections::HashSet,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Condvar, LazyLock, Mutex, PoisonError,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use camera::{
    AccessUnit, CameraError, CaptureTime, CodecParams, ErrorKind, Feed, Message, MetadataDoc,
    Status, VideoCodec,
};
use foundation::{
    CancelToken, ColorDesc, ErrorCode, FrameFailure, FrameId, FrameLayout, Interrupt, Matrix,
    MediaTime, PixelFormat, Plane, UserError, VideoFrame,
};
use handler_api::{
    DecodeError, DecodeSummary, Decoder, Form, Header, Input, InputMode, OnEqualKey, SceneSink,
    Spec, Values,
};
use scene::MatchBasis as Basis;
use scene::matching::{MatchPolicy, Sticky};
use scene::{
    BoundingBox, ClassRule, Coverage, Entity, EntityId, Event, FilterOption, FilterPolicy,
    Geometry, MatchBasis, Observation, Operation, Scene, SceneTime, TimeSlice,
};
use tokio::sync::{mpsc, watch};
use workspace::{LiveOverlay, LiveVideoContent, ResolvedCamera};

use super::{
    bridge::Waiting,
    connector::{Broker, Connector, Decoded, Docs, Inputs, Transport, UnitDecoder},
};

/// What a test pushes into one RTSP connection and reads of it.
pub struct VideoWire {
    /// Access units the connection delivers.
    pub units: mpsc::Sender<AccessUnit>,
    /// Metadata documents the connection delivers, when it has any.
    pub docs: Option<mpsc::Sender<Feed<MetadataDoc>>>,
    /// The connection's status.
    pub status: watch::Sender<Status>,
    pub(crate) closed: Arc<AtomicBool>,
    closing: watch::Sender<bool>,
}

#[cfg(test)]
impl VideoWire {
    /// Waits for the old connection to begin closing, even if the close is held.
    pub(crate) async fn wait_closing(&self) {
        let mut closing = self.closing.subscribe();
        tokio::time::timeout(Duration::from_secs(5), closing.wait_for(|started| *started))
            .await
            .expect("video transport did not start closing")
            .unwrap();
    }
}

/// What a test pushes into one MQTT or DataHub connection and reads of it.
pub(crate) struct MessageWire {
    #[cfg_attr(not(test), allow(dead_code, reason = "read by this crate's own tests"))]
    pub(crate) messages: mpsc::Sender<Feed<Message>>,
    pub(crate) status: watch::Sender<Status>,
    pub(crate) closed: Arc<AtomicBool>,
}

#[derive(Default)]
struct World {
    video_count: watch::Sender<usize>,
    videos: Mutex<Vec<Arc<VideoWire>>>,
    messages: Mutex<Vec<Arc<MessageWire>>>,
    /// The cameras whose MQTT client a connection holds.
    leased: Mutex<HashSet<String>>,
    /// While set, closing an RTSP connection does not finish.
    closing_held: watch::Sender<bool>,
}

/// A connector over channels the test drives. Connections opened through it are listed in the order they opened.
#[derive(Clone, Default)]
pub struct FakeConnector(Arc<World>);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl FakeConnector {
    /// Keeps the closing of RTSP connections from finishing (or lets it).
    #[cfg(test)]
    pub(crate) fn hold_closing(&self, held: bool) {
        self.0.closing_held.send_replace(held);
    }

    /// The RTSP connections opened so far.
    pub fn videos(&self) -> Vec<Arc<VideoWire>> {
        lock(&self.0.videos).clone()
    }

    /// Waits for an expected transport, failing instead of leaving a broken retry hanging.
    pub async fn wait_videos(&self, count: usize) {
        let mut changed = self.0.video_count.subscribe();
        tokio::time::timeout(Duration::from_secs(5), changed.wait_for(|n| *n >= count))
            .await
            .expect("replacement video transport deadline")
            .unwrap();
    }

    /// The MQTT and DataHub connections opened so far that were not refused.
    #[cfg(test)]
    pub(crate) fn messages(&self) -> Vec<Arc<MessageWire>> {
        lock(&self.0.messages).clone()
    }

    fn message_transport(
        &self,
        wire: Arc<MessageWire>,
        rx: mpsc::Receiver<Feed<Message>>,
        waiting: Waiting,
        release: Option<String>,
    ) -> Transport {
        let status = wire.status.subscribe();
        let world = Arc::clone(&self.0);
        lock(&self.0.messages).push(Arc::clone(&wire));
        Transport::new(
            Inputs {
                video: None,
                docs: Some(Docs::Messages {
                    messages: rx,
                    waiting,
                }),
                status,
            },
            async move {
                // Giving the camera back takes a few round trips.
                for _ in 0..8 {
                    tokio::task::yield_now().await;
                }
                if let Some(host) = release {
                    lock(&world.leased).remove(&host);
                }
                wire.closed.store(true, Ordering::Release);
            },
        )
    }
}

impl Connector for FakeConnector {
    fn video(&self, _camera: &ResolvedCamera, metadata: bool) -> Transport {
        let (units, unit_rx) = mpsc::channel(64);
        let (docs, docs_rx) = if metadata {
            let (tx, rx) = mpsc::channel(512);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        let (status_tx, status) = watch::channel(Status::Connecting);
        let wire = Arc::new(VideoWire {
            units,
            docs,
            status: status_tx,
            closed: Arc::default(),
            closing: watch::Sender::default(),
        });
        let count = {
            let mut videos = lock(&self.0.videos);
            videos.push(Arc::clone(&wire));
            videos.len()
        };
        self.0.video_count.send_replace(count);
        let mut held = self.0.closing_held.subscribe();
        Transport::new(
            Inputs {
                video: Some(unit_rx),
                docs: docs_rx.map(Docs::Metadata),
                status,
            },
            async move {
                wire.closing.send_replace(true);
                let _ = held.wait_for(|held| !*held).await;
                wire.closed.store(true, Ordering::Release);
            },
        )
    }

    fn mqtt(&self, camera: &ResolvedCamera, _broker: &Broker, _source_key: &str) -> Transport {
        let (messages, rx) = mpsc::channel(512);
        let held = lock(&self.0.leased).insert(camera.host.clone());
        if !held {
            let busy = CameraError::fake(ErrorKind::Busy, "another subscription holds the camera");
            let (_, status) = watch::channel(Status::Failed(busy));
            return Transport::new(
                Inputs {
                    video: None,
                    docs: None,
                    status,
                },
                async {},
            );
        }
        let wire = Arc::new(MessageWire {
            messages,
            status: watch::channel(Status::Connecting).0,
            closed: Arc::default(),
        });
        self.message_transport(wire, rx, Waiting::Newest, Some(camera.host.clone()))
    }

    fn datahub(&self, _camera: &ResolvedCamera, _topic: &str, _channel: u32) -> Transport {
        let (messages, rx) = mpsc::channel(512);
        let wire = Arc::new(MessageWire {
            messages,
            status: watch::channel(Status::Connecting).0,
            closed: Arc::default(),
        });
        self.message_transport(wire, rx, Waiting::Queue, None)
    }

    fn decoder(
        &self,
        _codec: VideoCodec,
        _parameter_sets: &[u8],
    ) -> Result<Box<dyn UnitDecoder>, UserError> {
        Ok(Box::new(FakeCodec::default()))
    }
}

/// A codec for units that are one byte: the luma of a 2x2 picture. A unit without a byte cannot be decoded. A unit of
/// two bytes (see [`held_back`]) waits for the next two-byte unit, so other pictures can pass it.
#[derive(Default)]
struct FakeCodec {
    held: Option<(u8, FrameId)>,
}

impl UnitDecoder for FakeCodec {
    fn decode<'a>(
        &'a mut self,
        unit: Bytes,
        id: FrameId,
    ) -> Pin<Box<dyn Future<Output = Decoded> + Send + 'a>> {
        Box::pin(async move {
            let (unit, id) = if unit.len() == 2 {
                let Some((luma, held)) = self.held.replace((unit[0], id)) else {
                    return Ok(None);
                };
                (Bytes::from(vec![luma]), held)
            } else {
                (unit, id)
            };
            if unit.is_empty() {
                return Err(FrameFailure {
                    sequence_id: id.sequence_id,
                    error: UserError::new(ErrorCode::DecodeFailed, "A damaged picture"),
                });
            }
            let plane = |stride, len| Plane { stride, len };
            let layout = FrameLayout {
                width: 2,
                height: 2,
                format: PixelFormat::I420,
                color: ColorDesc {
                    matrix: Matrix::Bt709,
                    full_range: false,
                },
                planes: [plane(2, 4), plane(1, 1), plane(1, 1)],
            };
            let luma = unit.first().copied().unwrap_or(0);
            let data = Bytes::from(vec![luma, luma, luma, luma, 128, 128]);
            VideoFrame::new(id, true, layout, data)
                .map(Some)
                .map_err(|error| FrameFailure {
                    sequence_id: id.sequence_id,
                    error,
                })
        })
    }
}

/// A video unit of connection `epoch` that cannot be decoded, captured at `capture_us` microseconds.
#[cfg(test)]
pub(crate) fn damaged(epoch: u32, capture_us: i64) -> AccessUnit {
    AccessUnit {
        data: Bytes::new(),
        ..unit(epoch, Some(capture_us), 0)
    }
}

/// Like [`unit`], but its picture comes out with the next held unit, under its original id.
#[cfg(test)]
pub(crate) fn held_back(epoch: u32, capture_us: i64, luma: u8) -> AccessUnit {
    AccessUnit {
        data: Bytes::from(vec![luma, 0]),
        ..unit(epoch, Some(capture_us), luma)
    }
}

/// A video unit of connection `epoch` captured at `capture_us` microseconds, whose picture has luma `luma`.
pub fn unit(epoch: u32, capture_us: Option<i64>, luma: u8) -> AccessUnit {
    AccessUnit {
        epoch,
        codec: Arc::new(CodecParams {
            codec: VideoCodec::H264,
            parameter_sets: Bytes::from_static(&[0, 0, 0, 1, 0x67]),
        }),
        keyframe: true,
        capture: capture_us.map(|us| (CaptureTime(us * 1000), camera::CaptureSource::Extension)),
        data: Bytes::from(vec![luma]),
    }
}

/// A run counter and holdable gate for the test decoder: while closed, it reads nothing.
#[derive(Default)]
pub struct Hold {
    runs: AtomicUsize,
    #[cfg(test)]
    last_run: Mutex<Option<CancelToken>>,
    closed: Mutex<bool>,
    changed: Condvar,
}

impl Hold {
    /// How many times the decoder has started.
    pub fn runs(&self) -> usize {
        self.runs.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(crate) fn last_run_cancelled(&self) -> bool {
        lock(&self.last_run)
            .as_ref()
            .is_some_and(CancelToken::is_cancelled)
    }

    /// Makes the decoder wait before its next record.
    #[cfg(test)]
    pub(crate) fn close(&self) {
        *lock(&self.closed) = true;
    }

    /// Lets the decoder go on.
    #[cfg(test)]
    pub(crate) fn open(&self) {
        *lock(&self.closed) = false;
        self.changed.notify_all();
    }

    fn wait(&self, cancel: &CancelToken) -> bool {
        let mut closed = lock(&self.closed);
        while *closed {
            if cancel.is_cancelled() {
                return false;
            }
            closed = self
                .changed
                .wait_timeout(closed, Duration::from_millis(10))
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        true
    }
}

static SPEC: LazyLock<Spec> = LazyLock::new(|| Spec {
    id: "LIVE_TEST".into(),
    plugin: "test".into(),
    name: "Live test".into(),
    extensions: Vec::new(),
    topics: Vec::new(),
    description: None,
    input_mode: InputMode::Stream,
    live: true,
    bases: vec![MatchBasis::Time],
    default_basis: MatchBasis::Time,
    options: Form::default(),
    version: 1,
});

/// A decoder of records `<microseconds>` (a Scene with one box at that time), `<microseconds> empty` and
/// `<microseconds> events` (a Scene with one event).
pub struct TestDecoder(pub Arc<Hold>);

impl TestDecoder {
    /// The id the handler registers under.
    pub(crate) const ID: &'static str = "LIVE_TEST";

    /// The one class filter the decoder offers, which a viewer is told of.
    pub(crate) fn filter() -> FilterPolicy {
        FilterPolicy {
            name: "",
            options: vec![FilterOption {
                id: "show_car".into(),
                label: "Car".into(),
                default_enabled: true,
                rule: ClassRule {
                    types: vec!["car".into()],
                    include_empty: false,
                    exclude: false,
                },
            }],
        }
    }
}

fn scene_of(line: &str) -> Scene {
    let mut parts = line.split(' ');
    let time = SceneTime::Timestamp(MediaTime(parts.next().unwrap_or("0").parse().unwrap_or(0)));
    let scene = Scene::new(TimeSlice::at(time));
    match parts.next() {
        Some("empty") => return scene,
        Some("events") => {
            let delete = Operation::Delete {
                entity: EntityId::from(1u64),
            };
            return scene
                .with_events(vec![Event::new(TimeSlice::at(time), delete)])
                .expect("a scene");
        }
        _ => {}
    }
    let mut entity = Entity::new(EntityId::from(1u64));
    entity.push_observation(Observation::new(
        time,
        Geometry::Box(BoundingBox::new(0.1, 0.1, 0.2, 0.2).expect("a box")),
    ));
    scene.with_entities(vec![entity]).expect("a scene")
}

impl Decoder for TestDecoder {
    fn spec(&self) -> &Spec {
        &SPEC
    }

    fn code_hash(&self) -> Option<[u8; 32]> {
        // Stand in for a plugin without executing an external program.
        Some([1; 32])
    }

    fn decode(
        &self,
        input: &mut dyn Input,
        _options: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
        #[cfg(test)]
        {
            *lock(&self.0.last_run) = Some(cancel.clone());
        }
        self.0.runs.fetch_add(1, Ordering::Release);
        sink.header(Header {
            filter: TestDecoder::filter(),
            coverage: Coverage::Sparse,
            metadata: Default::default(),
        });
        while let Some(record) = input.next(cancel)? {
            if !self.0.wait(cancel) {
                return Err(Interrupt::Cancelled);
            }
            let line = std::str::from_utf8(record.bytes).unwrap_or_default();
            let _ = sink.sample(scene_of(line), OnEqualKey::Replace);
        }
        Ok(DecodeSummary {
            warnings: Vec::new(),
            filter: TestDecoder::filter(),
            metadata: Default::default(),
            coverage: Coverage::Sparse,
        })
    }
}

/// A document the test decoder reads.
pub fn doc(epoch: u32, text: &str) -> Feed<MetadataDoc> {
    Feed::Item(MetadataDoc {
        epoch,
        capture: None,
        xml: Bytes::from(text.to_owned()),
    })
}

/// A live stream of `host` with `overlay`, a login and a fresh item id.
pub fn content(host: &str, overlay: LiveOverlay) -> LiveVideoContent {
    let item = foundation::ItemId::generate();
    LiveVideoContent {
        item_id: item,
        id: workspace::ContentId::of_item(&item),
        label: host.to_owned(),
        camera: ResolvedCamera {
            host: host.to_owned(),
            protocol: workspace::Protocol::Https,
            port: 443,
            rtsp_port: 554,
            rtsp_route: workspace::RtspRoute::Direct,
            head: 1,
            resolution: None,
            url: None,
            login: Some(workspace::Login {
                user: "root".into(),
                password: workspace::Secret::new("hunter2"),
            }),
        },
        overlay,
        extra_overlays: Vec::new(),
        slot: "live".into(),
    }
}

/// An overlay carried in the RTSP stream, decoded by the test decoder.
pub fn rtsp() -> LiveOverlay {
    LiveOverlay::Rtsp {
        handler: TestDecoder::ID.into(),
    }
}

#[cfg(test)]
pub(crate) fn mqtt(source_key: &str) -> LiveOverlay {
    mqtt_with_handler(source_key, TestDecoder::ID)
}

#[cfg(test)]
pub(crate) fn mqtt_with_handler(source_key: &str, handler: &str) -> LiveOverlay {
    LiveOverlay::Mqtt {
        handler: handler.into(),
        broker_host: "broker".into(),
        broker_port: 1883,
        broker_user: String::new(),
        broker_pass: workspace::Secret::new(""),
        source_key: source_key.into(),
    }
}

/// How the live lane matches in these tests: by time, with the default tolerance, nothing kept.
pub fn matching() -> MatchPolicy {
    MatchPolicy {
        basis: Some(Basis::Time),
        sticky: Sticky {
            enabled: false,
            timeout: None,
        },
        ..MatchPolicy::default()
    }
}
