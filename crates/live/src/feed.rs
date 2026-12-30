//! One camera pipeline: the connections, the tasks that read them, the live track the overlay builds, and what the
//! viewers of the pipeline are shown. Two viewers of the same camera share one [`Feed`].

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering},
    },
};

mod extras;

use crate::gate::Mono;
use extras::PluginExtras;
use foundation::{ErrorCode, FrameId, UserError};
use futures_util::future::join_all;
use handler_api::Settings;
use handlers::Handlers;
use playback::SharedFrame;
use scene_store::{Admission, LiveTrack, TrackRead, TrackSnapshot};
use tokio::{
    sync::{Mutex, Notify, watch},
    task::JoinHandle,
    time::Instant,
};
use workspace::LiveOverlay;

use super::{
    bridge::{Sessions, sessions},
    connector::{Closer, Connector, Docs},
    overlay::OverlayTask,
    source::{Spec, built_in},
    status::{Board, OverlayLink},
    video::VideoTask,
};

/// How many samples the overlay's live track keeps.
const TRACK_SAMPLES: usize = 1024;
/// How many gap markers a feed keeps for viewers that have not read them yet.
const GAPS_KEPT: usize = 32;

/// Time as the gate and the status read it: since the feed began, on tokio's clock, so a test that pauses the clock
/// decides every deadline.
#[derive(Clone, Copy)]
pub struct Clock {
    origin: Instant,
}

impl Clock {
    /// A clock that starts now.
    pub fn start() -> Self {
        Self {
            origin: Instant::now(),
        }
    }

    /// The time now.
    pub fn now(&self) -> Mono {
        Mono(self.origin.elapsed())
    }

    /// The instant `time` falls on.
    pub fn instant(&self, time: Mono) -> Instant {
        self.origin + time.0
    }
}

/// A unit the gate let out, with what the overlay knew when it did. Each viewer's lane selects from the snapshot, so
/// its own policy decides what it draws. The Events list advances with every unit, picture or not.
pub struct Released {
    /// The unit's place on the video clock: its capture time.
    pub id: FrameId,
    /// The decoded picture; `None` when the unit gave none (nobody is watching, or it could not be decoded).
    pub frame: Option<SharedFrame>,
    /// The overlay's track; `None` for a video without one.
    pub snapshot: Option<Arc<TrackSnapshot>>,
    /// Which connection of the feed released it: 0 for the first, one more for each Retry that reconnected.
    pub attempt: u64,
}

/// The samples a lane lost, newest last, for the Events list.
#[derive(Clone, Default)]
pub struct GapLog {
    next: u64,
    recent: VecDeque<(u64, i64)>,
}

impl GapLog {
    /// How many gaps there have been.
    pub fn count(&self) -> u64 {
        self.next
    }

    /// The times of the gaps from number `from` on, oldest first.
    pub fn since(&self, from: u64) -> Vec<i64> {
        self.recent
            .iter()
            .filter(|(number, _)| *number >= from)
            .map(|(_, time_us)| *time_us)
            .collect()
    }

    fn push(&mut self, time_us: i64) {
        self.recent.push_back((self.next, time_us));
        self.next += 1;
        while self.recent.len() > GAPS_KEPT {
            self.recent.pop_front();
        }
    }
}

/// One started overlay on a feed: its configuration, live track, and decoder session source.
pub(super) struct Overlay {
    pub(super) config: LiveOverlay,
    pub(super) track: Arc<LiveTrack>,
    pub(super) sessions: Sessions,
    // Kept so the track's weak reference to its listener stays valid.
    _listener: Arc<dyn Fn() + Send + Sync>,
}

impl Overlay {
    fn start(
        config: &LiveOverlay,
        handlers: &Handlers,
        wake: Option<Arc<Notify>>,
        snapshot_rev: &watch::Sender<u64>,
    ) -> Result<Self, UserError> {
        let id = config.handler().unwrap_or_default();
        let decoder = handlers.decoder(id).ok_or_else(|| {
            UserError::new(
                ErrorCode::UnknownHandler,
                format!("Unknown live overlay handler type: {id}"),
            )
        })?;
        let values = decoder.spec().options.validate(&Settings::new())?;
        let (sessions, feed) = sessions();
        let label = if wake.is_some() {
            "live"
        } else {
            "secondary live"
        };
        let track = LiveTrack::start(Arc::clone(decoder), values, Box::new(feed), TRACK_SAMPLES)
            .map_err(|e| {
                UserError::new(
                    ErrorCode::Internal,
                    format!("The {label} overlay could not start: {e}"),
                )
            })?;
        let (rev_tx, seen, track_ref) = (
            snapshot_rev.clone(),
            AtomicU64::new(0),
            Arc::downgrade(&track),
        );
        let listener: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(wake) = &wake {
                wake.notify_one();
            }
            if let Some(track) = track_ref.upgrade() {
                let rev = track.entity_snapshot_rev();
                if rev != seen.swap(rev, Ordering::AcqRel) {
                    rev_tx.send_modify(|n| *n = n.wrapping_add(1));
                }
            }
        });
        track.on_change(Arc::downgrade(&listener));
        Ok(Self {
            config: config.clone(),
            track,
            sessions,
            _listener: listener,
        })
    }
}

/// What a feed's tasks and viewers share.
pub struct Shared {
    pub(super) clock: Clock,
    /// Frame identity belongs to the shared feed, including across transport replacement on Retry.
    pub(super) next_sequence: AtomicU64,
    pub(super) board: Board,
    pub(super) frames: watch::Sender<Option<Arc<Released>>>,
    /// The newest decoded picture, kept when later units give none (nobody watching, a unit that does not decode).
    pub(super) picture: watch::Sender<Option<SharedFrame>>,
    pub(super) gaps: watch::Sender<GapLog>,
    pub(super) connector: Arc<dyn Connector>,
    pub(super) camera: workspace::ResolvedCamera,
    pub(super) primary: Option<Overlay>,
    pub(super) extras: Vec<Overlay>,
    /// Bumped whenever any track on this feed indexes a new entity picture.
    pub(super) snapshot_rev: watch::Sender<u64>,
    /// Woken after every publication of the primary track, so a held frame its overlay settled may leave.
    pub(super) published: Arc<Notify>,
    /// Viewers that are not paused. With none, the video is read and dropped, not decoded.
    pub(super) watching: AtomicUsize,
    /// The capture time of the newest video unit, microseconds, or `i64::MIN` before the first: the video clock
    /// where an overlay document has no time of its own.
    video_us: AtomicI64,
}

impl Shared {
    /// A gap of the overlay began at `time_us` on the video clock.
    pub(super) fn gap(&self, time_us: i64) {
        self.gaps.send_modify(|log| log.push(time_us));
    }

    /// Notes the capture time of a video unit.
    pub(super) fn video_at(&self, time_us: i64) {
        self.video_us.store(time_us, Ordering::Release);
    }

    /// The capture time of the newest video unit, if there was one.
    pub(super) fn video_now(&self) -> Option<i64> {
        Some(self.video_us.load(Ordering::Acquire)).filter(|time| *time != i64::MIN)
    }

    /// The overlays that stay active for the lifetime of the feed.
    pub(super) fn overlays(&self) -> impl DoubleEndedIterator<Item = &Overlay> {
        self.primary.iter().chain(&self.extras)
    }

    /// The primary overlay's live track, if the stream has one.
    pub(super) fn primary_track(&self) -> Option<&Arc<LiveTrack>> {
        self.primary.as_ref().map(|overlay| &overlay.track)
    }

    /// The primary track as a reader.
    pub(super) fn track_read(&self) -> Option<Arc<dyn TrackRead>> {
        self.primary_track()
            .cloned()
            .map(|track| track as Arc<dyn TrackRead>)
    }
}

/// The tasks and connections of one attempt.
struct Run {
    /// 0 for the first connection, one more for each Retry that reconnected.
    attempt: u64,
    stop: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
    closers: Vec<Closer>,
}

impl Run {
    fn new(attempt: u64) -> Self {
        Self {
            attempt,
            stop: watch::channel(false).0,
            tasks: Vec::new(),
            closers: Vec::new(),
        }
    }

    /// Starts this attempt's overlay transports and their readers.
    fn subscribe(
        &mut self,
        shared: &Arc<Shared>,
        primary: Option<&Overlay>,
        extras: &[Overlay],
        mut embedded: Option<Docs>,
    ) {
        for (primary, overlay) in primary
            .into_iter()
            .map(|o| (true, o))
            .chain(extras.iter().map(|o| (false, o)))
        {
            let (docs, link) = match (primary, &overlay.config) {
                (true, LiveOverlay::Rtsp { .. }) => match embedded.take() {
                    Some(docs) => (Some(docs), None),
                    None => continue,
                },
                (
                    true,
                    LiveOverlay::Mqtt {
                        broker_host,
                        broker_port,
                        broker_user,
                        broker_pass,
                        source_key,
                        ..
                    },
                ) => {
                    let login = (!broker_user.is_empty() || !broker_pass.is_empty()).then(|| {
                        workspace::Login {
                            user: broker_user.clone(),
                            password: broker_pass.clone(),
                        }
                    });
                    let broker = super::connector::Broker {
                        host: broker_host.clone(),
                        port: *broker_port,
                        login,
                    };
                    let (inputs, closer) = shared
                        .connector
                        .mqtt(&shared.camera, &broker, source_key)
                        .split();
                    self.closers.push(closer);
                    (inputs.docs, Some(inputs.status))
                }
                (_, LiveOverlay::DataHub { topic, channel, .. }) => {
                    let (inputs, closer) = shared
                        .connector
                        .datahub(&shared.camera, topic, *channel)
                        .split();
                    self.closers.push(closer);
                    (inputs.docs, Some(inputs.status))
                }
                _ => continue,
            };
            self.tasks.push(tokio::spawn(
                OverlayTask::new(
                    Arc::clone(shared),
                    primary,
                    overlay,
                    docs,
                    link,
                    self.stop.subscribe(),
                )
                .run(),
            ));
        }
        if let Some(check) = super::snapshot_check::check_object_snapshots(
            shared,
            self.stop.subscribe(),
            primary.into_iter().chain(extras),
        ) {
            self.tasks.push(check);
        }
    }

    /// Stops the tasks, then closes every connection and waits for each.
    async fn end(self) {
        self.stop.send_replace(true);
        for task in self.tasks {
            let _ = task.await;
        }
        join_all(self.closers).await;
    }
}

/// A running pipeline. Opens its connections when made and holds them until [`close`](Self::close).
pub struct Feed {
    pub(super) shared: Arc<Shared>,
    pub(super) spec: Spec,
    plugins: Option<PluginExtras>,
    /// `None` once closed.
    run: Mutex<Option<Run>>,
    /// Viewers attached; read and changed under the registry's lock.
    pub(super) viewers: AtomicUsize,
    closed: AtomicBool,
    /// Whether a retry is waiting for the run or reconnecting; a request meanwhile is already answered by it.
    retrying: AtomicBool,
}

impl Feed {
    /// Starts the pipeline of `spec` for its first viewer. Needs a running Tokio runtime.
    pub fn start(
        spec: Spec,
        connector: Arc<dyn Connector>,
        handlers: &Handlers,
        admission: Admission,
    ) -> Result<Arc<Self>, UserError> {
        let clock = Clock::start();
        let link = match &spec.overlay {
            LiveOverlay::None => OverlayLink::None,
            LiveOverlay::Rtsp { .. } => OverlayLink::Embedded,
            LiveOverlay::Mqtt { .. } | LiveOverlay::DataHub { .. } => OverlayLink::Separate,
        };
        let published = Arc::new(Notify::new());
        let (snapshot_rev, _) = watch::channel(0u64);
        let primary = spec
            .overlay
            .handler()
            .map(|_| {
                Overlay::start(
                    &spec.overlay,
                    handlers,
                    Some(Arc::clone(&published)),
                    &snapshot_rev,
                )
            })
            .transpose()?;
        let extras = spec
            .extra_overlays
            .iter()
            .filter(|extra| built_in(extra))
            .map(|extra| Overlay::start(extra, handlers, None, &snapshot_rev))
            .collect::<Result<Vec<_>, _>>()?;
        let shared = Arc::new(Shared {
            clock,
            next_sequence: AtomicU64::new(1),
            board: Board::new(link, clock.now()),
            frames: watch::channel(None).0,
            picture: watch::channel(None).0,
            gaps: watch::channel(GapLog::default()).0,
            connector,
            camera: spec.camera.clone(),
            primary,
            extras,
            snapshot_rev,
            published,
            watching: AtomicUsize::new(0),
            video_us: AtomicI64::new(i64::MIN),
        });
        let plugins = if shared.extras.len() < spec.extra_overlays.len() {
            let plugins = PluginExtras::new(Arc::clone(&shared));
            if admission == Admission::Compute {
                plugins.acquire(&spec, handlers, &shared)?;
            }
            Some(plugins)
        } else {
            None
        };
        let run = Self::connect(&shared, 0);
        Ok(Arc::new(Self {
            shared,
            spec,
            plugins,
            run: Mutex::new(Some(run)),
            viewers: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            retrying: AtomicBool::new(false),
        }))
    }

    /// Registered under the same lock as the total number of viewers.
    pub(super) fn acquire_owner(&self, handlers: &Handlers) -> Result<(), UserError> {
        if let Some(plugins) = &self.plugins {
            plugins.acquire(&self.spec, handlers, &self.shared)?;
        }
        Ok(())
    }

    pub(super) fn release_owner(&self) {
        if let Some(plugins) = &self.plugins {
            plugins.release();
        }
    }

    /// The newest stored picture for `entity` across this feed's active overlay tracks.
    pub(super) fn entity_snapshot(&self, entity: &str) -> Option<scene::Image> {
        let cancel = foundation::CancelToken::new();
        let extras = self
            .plugins
            .as_ref()
            .map(PluginExtras::tracks)
            .unwrap_or_default();
        self.shared
            .overlays()
            .map(|overlay| &overlay.track)
            .chain(&extras)
            .rev()
            .filter_map(|track| track.entity_snapshot(entity, &cancel).ok().flatten())
            .max_by_key(|image| image.timestamp)
    }

    /// Opens the camera connection and the overlays that last as long as the feed.
    fn connect(shared: &Arc<Shared>, attempt: u64) -> Run {
        let mut run = Run::new(attempt);
        let embedded_meta = matches!(
            shared.primary.as_ref().map(|o| &o.config),
            Some(LiveOverlay::Rtsp { .. })
        );
        let (video, closer) = shared
            .connector
            .video(&shared.camera, embedded_meta)
            .split();
        run.closers.push(closer);
        run.tasks.push(tokio::spawn(
            VideoTask::new(
                Arc::clone(shared),
                video.video,
                video.status,
                run.stop.subscribe(),
                attempt,
            )
            .run(),
        ));
        run.subscribe(shared, shared.primary.as_ref(), &shared.extras, video.docs);
        run
    }

    /// Asks for [`retry`](Self::retry) in the background, unless one is already waiting or running: any number of
    /// requests while the old connections close leave one task, not one each. Needs a running Tokio runtime.
    pub fn request_retry(self: &Arc<Self>, admission: Admission) {
        // A Guest may already be retrying the camera. The Owner's request for the plugin is independent.
        if admission == Admission::Compute
            && let Some(plugins) = &self.plugins
            && self.shared.board.needs_plugin_retry()
        {
            plugins.retry();
        }
        if self.retrying.swap(true, Ordering::AcqRel) {
            return;
        }
        let feed = Arc::clone(self);
        tokio::spawn(async move {
            feed.retry().await;
            feed.retrying.store(false, Ordering::Release);
        });
    }

    /// Reopens a failed or stalled camera while it still has viewers.
    async fn retry(&self) {
        let mut run = self.run.lock().await;
        if !self.owned() || !self.shared.board.needs_retry(self.shared.clock.now()) {
            return;
        }
        let Some(failed) = run.take() else {
            return;
        };
        let attempt = failed.attempt + 1;
        failed.end().await;
        // Ending the connections can take several request timeouts; the viewers may have gone meanwhile.
        if !self.owned() {
            return;
        }
        self.shared.board.restart(self.shared.clock.now());
        *run = Some(Self::connect(&self.shared, attempt));
    }

    /// Whether a viewer still holds the feed and it was not closed.
    fn owned(&self) -> bool {
        self.viewers.load(Ordering::Acquire) > 0 && !self.closed.load(Ordering::Acquire)
    }

    /// Ends the pipeline and waits until every connection is closed, a camera's MQTT publisher included. A closer
    /// that finds another one at work waits for it, so none reports closed while a connection is still ending.
    pub async fn close(&self) {
        let mut run = self.run.lock().await;
        let camera = async {
            if let Some(run) = run.take() {
                run.end().await;
            }
        };
        let extras = async {
            if let Some(plugins) = &self.plugins {
                plugins.close().await;
            }
        };
        futures_util::future::join(camera, extras).await;
        self.closed.store(true, Ordering::Release);
    }

    /// Whether [`close`](Self::close) has finished.
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}
