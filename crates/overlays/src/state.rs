//! The state a viewer's overlays share between the caller and the source threads, and the rules that change it.
//!
//! Like playback's sources, nothing is queued without a bound: a want updates the windows in place, a source thread
//! derives its next sample from them (`pull`), and the consumer takes at most four encoded items per source, so a
//! slow consumer or a burst of wants cannot grow anything. The rules that move the windows are in `data`, those that
//! pick what to send next in `pull`.

use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    ops::RangeInclusive,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Instant,
};

use foundation::{CancelToken, MediaTime, Timeline, UserError, Warning};
use handler_api::OverlayRef;
use playback::{FrameSet, Want};
use scene::matching::{Alignment, SampleKeys};
use scene_store::{TrackRead, TrackSnapshot};
use tokio::sync::Notify;

use crate::{
    LanePolicy, LaneStatus, OverlayEvent, SampleItem, data::LaneWindow, ingest::Aligned,
    worker::Pool,
};

/// Encoded items a source keeps waiting for the consumer; its worker stops encoding while they are full.
pub(crate) const READY_PER_SOURCE: usize = 4;

/// Notices kept for a consumer that is slow to read them; older problems are dropped first.
const NOTICE_LIMIT: usize = 64;

/// Distinct problems one lane reports per load, so a file with many damaged samples cannot flood the consumer.
const REPORTED_LIMIT: usize = 16;

/// What a viewer's overlays share with the shared worker pool.
pub(crate) struct Shared {
    pub(crate) state: Mutex<State>,
    /// Shared worker pool for track loads and sample encodes.
    pub(crate) pool: Arc<Pool>,
    /// Wakes `next_event`: a notice, an item, a window change or close.
    pub(crate) wake: Notify,
    /// Cancelled on close; interrupts loads in progress.
    pub(crate) cancel: CancelToken,
    pub(crate) timeline: Timeline,
}

impl Shared {
    pub(crate) fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Marks the viewer closed, drops change listeners, cancels loads and wakes the consumer.
    pub(crate) fn close(&self) {
        {
            let mut state = self.lock();
            state.closed = true;
            for source in &mut state.sources {
                source.listener = None;
                source.encode_scheduled = false;
            }
        }
        self.cancel.cancel();
        self.wake.notify_waiters();
    }

    /// Closes a viewer that ended without being closed: every source that has not failed fails with `error`, so the
    /// consumer stops waiting for items that will not come.
    pub(crate) fn abort(&self, error: &UserError) {
        {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.fail_unfinished(error);
        }
        self.close();
    }

    /// Enqueues encode jobs for the given `sources` onto the shared worker pool.
    pub(crate) fn spawn_encodes(self: &Arc<Self>, sources: Vec<usize>) {
        for source in sources {
            self.pool.spawn_encode(self, source);
        }
    }

    /// Runs `change`, fills ready items from the cache, schedules remaining work and wakes the consumer.
    pub(crate) fn update<T>(self: &Arc<Self>, change: impl FnOnce(&mut State) -> T) -> T {
        let (result, to_schedule) = {
            let mut state = self.lock();
            let result = change(&mut state);
            let to_schedule = state.fill_ready_cached();
            (result, to_schedule)
        };
        self.spawn_encodes(to_schedule);
        self.wake.notify_waiters();
        result
    }
}

pub(crate) struct State {
    pub(crate) closed: bool,
    pub(crate) want: Option<Want>,
    pub(crate) last_frame: u64,
    pub(crate) lanes: Vec<Lane>,
    pub(crate) sources: Vec<Source>,
    /// Statuses and problems, delivered before any item.
    pub(crate) notices: VecDeque<OverlayEvent>,
    /// The most bytes of Sample Items the viewer holds at once.
    pub(crate) budget: u64,
    /// The serial of the next Sample Item sent.
    pub(crate) next_serial: u64,
    /// The data window not yet told to the consumer; only the latest matters.
    pub(crate) window_notice: Option<RangeInclusive<u64>>,
    /// The data window of the last want.
    pub(crate) applied: Option<RangeInclusive<u64>>,
    /// The revision the next finished load gets; starts at 1.
    pub(crate) next_revision: u32,
}

/// Where a source's track stands.
pub(crate) enum Load {
    Loading,
    /// The track, and the snapshot of it the lanes' maps and the sample window were last made from.
    Ready(Arc<dyn TrackRead>, Arc<TrackSnapshot>),
    Failed,
}

pub(crate) struct Lane {
    /// The lane's source, or none for a plain lane.
    pub(crate) source: Option<usize>,
    pub(crate) policy: LanePolicy,
    /// The policy revision the client last sent.
    pub(crate) revision: u32,
    /// The map of every frame of the data window; empty while the lane has nothing to send.
    pub(crate) window: LaneWindow,
    /// Frames of the data window whose map was sent under this revision. Leaving the window forgets them.
    pub(crate) maps_sent: FrameSet,
    /// The problems already reported since the source loaded.
    pub(crate) reported: HashSet<String>,
    /// The alignment and warning last computed for the lane's file and policy.
    pub(crate) aligned: Option<Aligned>,
    /// The alignment and warning in the last status queued for the lane.
    pub(crate) told: Option<(Alignment, Option<Warning>)>,
}

/// One overlay file of a viewer, shared by every lane that draws it.
pub(crate) struct Source {
    pub(crate) overlay: OverlayRef,
    pub(crate) load: Load,
    pub(crate) data_revision: u32,
    /// The mean item size the lanes were told, measured when the revision began and again when the ingest ended.
    pub(crate) mean_sample_bytes: u32,
    /// When the lanes were last told the source's status.
    pub(crate) last_ready: Instant,
    /// The sample window: each sample the subscribed lanes need, with the frame it ranks by.
    pub(crate) window: BTreeMap<u64, u64>,
    /// Samples the viewer holds, as far as the backend counts: sent, and not told to drop.
    pub(crate) sent: BTreeMap<u64, Held>,
    /// Samples the viewer still holds that the backend has stopped counting; its `Evict` is not sent yet. A sample
    /// that returns to the window before then is counted again.
    pub(crate) evicting: BTreeMap<u64, Held>,
    /// Encoded and not yet sent; in none of `sent` and `evicting`.
    pub(crate) ready: Vec<(u64, Arc<[u8]>)>,
    /// Samples that were encoded and did not fit the budget, with their sizes. Their items are dropped so that the
    /// encoder goes on to later samples; it encodes one again when its size fits.
    pub(crate) blocked: BTreeMap<u64, u64>,
    /// Whether an encode job for this source is currently queued or running in the shared pool.
    pub(crate) encode_scheduled: bool,
    /// Keeps the track's `on_change` weak listener alive until this viewer closes.
    pub(crate) listener: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// One send of a sample.
#[derive(Clone, Copy)]
pub(crate) struct Held {
    /// Identifies the send, so handing back an older one does not undo a newer one.
    pub(crate) serial: u64,
    /// The size of the item.
    pub(crate) bytes: u64,
}

impl State {
    /// A viewer with one lane per entry of `lanes`; lanes on the same file share a source, and each source starts
    /// loading.
    pub(crate) fn new(lanes: Vec<Option<OverlayRef>>, last_frame: u64, budget: u64) -> Self {
        let mut sources: Vec<Source> = Vec::new();
        let mut notices = VecDeque::new();
        let lanes = lanes
            .into_iter()
            .enumerate()
            .map(|(index, overlay)| {
                let source = overlay.map(|overlay| {
                    let known = sources.iter().position(|source| {
                        let held = &source.overlay;
                        held.source == overlay.source
                            && held.handler == overlay.handler
                            && held.options == overlay.options
                    });
                    notices.push_back(OverlayEvent::Status {
                        lane: lane_id(index),
                        status: LaneStatus::Loading,
                    });
                    known.unwrap_or_else(|| {
                        sources.push(Source {
                            overlay,
                            load: Load::Loading,
                            data_revision: 0,
                            mean_sample_bytes: 0,
                            last_ready: Instant::now(),
                            window: BTreeMap::new(),
                            sent: BTreeMap::new(),
                            evicting: BTreeMap::new(),
                            ready: Vec::new(),
                            blocked: BTreeMap::new(),
                            encode_scheduled: false,
                            listener: None,
                        });
                        sources.len() - 1
                    })
                });
                Lane {
                    source,
                    policy: LanePolicy::default(),
                    revision: 0,
                    window: LaneWindow::default(),
                    maps_sent: FrameSet::new(),
                    reported: HashSet::new(),
                    aligned: None,
                    told: None,
                }
            })
            .collect();
        Self {
            closed: false,
            want: None,
            last_frame,
            lanes,
            sources,
            notices,
            budget,
            next_serial: 0,
            window_notice: None,
            applied: None,
            next_revision: 1,
        }
    }

    /// The lanes of `source`, with their wire ids.
    pub(crate) fn lanes_of(&self, source: usize) -> impl Iterator<Item = usize> + '_ {
        self.lanes
            .iter()
            .enumerate()
            .filter(move |(_, lane)| lane.source == Some(source))
            .map(|(index, _)| index)
    }

    /// Fails every source that has not failed already, and with it its lanes.
    fn fail_unfinished(&mut self, error: &UserError) {
        for source in 0..self.sources.len() {
            if !matches!(self.sources[source].load, Load::Failed) {
                self.fail(source, error);
            }
        }
    }

    pub(crate) fn fail(&mut self, source: usize, error: &UserError) {
        self.sources[source].load = Load::Failed;
        let slot = &mut self.sources[source];
        slot.window.clear();
        slot.sent.clear();
        slot.evicting.clear();
        slot.ready.clear();
        slot.blocked.clear();
        for lane in self.lanes_of(source).collect::<Vec<_>>() {
            self.lanes[lane].window = LaneWindow::default();
            self.push_notice(OverlayEvent::Status {
                lane: lane_id(lane),
                status: LaneStatus::Failed(error.clone()),
            });
        }
    }

    /// Records how a source's load ended; a load finishing after the viewer closed is not reported. A new track
    /// takes the next data revision and starts every set of its lanes from empty.
    pub(crate) fn finish_load(
        &mut self,
        source: usize,
        result: Result<(Arc<dyn TrackRead>, u32), UserError>,
        timeline: &Timeline,
    ) {
        if self.closed || source >= self.sources.len() {
            return;
        }
        match result {
            Ok((track, mean)) => {
                let snapshot = track.snapshot();
                self.begin_revision(source, track, snapshot, mean, timeline);
            }
            Err(error) => self.fail(source, &error),
        }
    }

    /// Fills each source from the cache for one turn. Even a full turn of hits can leave work for a worker
    /// when oversized items were parked and the consumer has nothing to send.
    pub(crate) fn fill_ready_cached(&mut self) -> Vec<usize> {
        if self.closed {
            return Vec::new();
        }
        let mut to_schedule = Vec::new();
        for source in 0..self.sources.len() {
            if self.sources[source].window.is_empty()
                || !matches!(self.sources[source].load, Load::Ready(..))
            {
                continue;
            }
            let mut next = self.next_encode(source);
            for _ in 0..READY_PER_SOURCE {
                let Some((sample, data_revision)) = next else {
                    break;
                };
                let cached = match &self.sources[source].load {
                    Load::Ready(track, held) => usize::try_from(sample)
                        .ok()
                        .and_then(|index| track.cached_item_in(held, index)),
                    _ => None,
                };
                let Some(item) = cached else {
                    break;
                };
                self.finish_encode(source, data_revision, sample, item, None);
                next = self.next_encode(source);
            }
            if next.is_some() && !self.sources[source].encode_scheduled {
                self.sources[source].encode_scheduled = true;
                to_schedule.push(source);
            }
        }
        to_schedule
    }

    /// Commits an encoded sample if it still belongs: same revision, in the sample window and not sent. A problem
    /// that made it an empty item is reported to every lane of the source.
    pub(crate) fn finish_encode(
        &mut self,
        source: usize,
        data_revision: u32,
        sample: u64,
        item: Arc<[u8]>,
        problem: Option<String>,
    ) {
        let Some(slot) = self.sources.get_mut(source) else {
            return;
        };
        // A seek can fill the queue from cache during an encode. The worker will revisit it by current rank.
        if slot.ready.len() >= READY_PER_SOURCE
            || slot.data_revision != data_revision
            || !slot.window.contains_key(&sample)
            || slot.sent.contains_key(&sample)
            || slot.evicting.contains_key(&sample)
            || slot.ready.iter().any(|(held, _)| *held == sample)
        {
            return;
        }
        slot.blocked.remove(&sample);
        slot.ready.push((sample, item));
        if let Some(reason) = problem {
            for lane in self.lanes_of(source).collect::<Vec<_>>() {
                self.report(lane, reason.clone());
            }
        }
    }

    /// Takes back an event the consumer did not deliver, so what the viewer still needs of it is offered again: a
    /// sample is encoded and sent again, a map run's frames are sent again. A sample counts only if it is still the
    /// send that was handed back (its serial), and an event of another revision is of no concern any more.
    pub(crate) fn undelivered(&mut self, event: &OverlayEvent) {
        match event {
            OverlayEvent::Sample(item) => {
                let Some(slot) = self.sources.get_mut(usize::from(item.source)) else {
                    return;
                };
                if slot.data_revision != item.data_revision {
                    return;
                }
                for held in [&mut slot.sent, &mut slot.evicting] {
                    if held
                        .get(&item.sample)
                        .is_some_and(|held| held.serial == item.serial)
                    {
                        held.remove(&item.sample);
                    }
                }
            }
            OverlayEvent::Map(run) => {
                let Some(lane) = self.lanes.get_mut(usize::from(run.lane)) else {
                    return;
                };
                let Some(source) = lane.source.filter(|_| lane.revision == run.policy_revision)
                else {
                    return;
                };
                let slot = &mut self.sources[source];
                if slot.data_revision != run.data_revision {
                    return;
                }
                lane.maps_sent.remove_range(&run.frames());
            }
            OverlayEvent::Status { .. }
            | OverlayEvent::Problem { .. }
            | OverlayEvent::Window { .. }
            | OverlayEvent::Evict { .. } => {}
        }
    }

    /// Tells the consumer about a problem unless this load already did.
    pub(crate) fn report(&mut self, lane: usize, reason: String) {
        let Some(slot) = self.lanes.get_mut(lane) else {
            return;
        };
        if slot.reported.len() >= REPORTED_LIMIT || !slot.reported.insert(reason.clone()) {
            return;
        }
        self.push_notice(OverlayEvent::Problem {
            lane: lane_id(lane),
            reason,
        });
    }

    pub(crate) fn push_notice(&mut self, event: OverlayEvent) {
        if self.notices.len() >= NOTICE_LIMIT
            && let Some(oldest) = self
                .notices
                .iter()
                .position(|notice| matches!(notice, OverlayEvent::Problem { .. }))
        {
            self.notices.remove(oldest);
        }
        self.notices.push_back(event);
    }

    pub(crate) fn pop_notice(&mut self) -> Option<OverlayEvent> {
        self.notices.pop_front()
    }

    /// The sample item of an encoded sample as the consumer gets it.
    pub(crate) fn sample_item(
        &self,
        source: usize,
        sample: u64,
        serial: u64,
        item: Arc<[u8]>,
        timeline: &Timeline,
    ) -> SampleItem {
        let slot = &self.sources[source];
        let (time, frame_number) = match &slot.load {
            Load::Ready(_, snapshot) => sample_clock(&snapshot.keys, sample, timeline),
            Load::Loading | Load::Failed => (None, None),
        };
        SampleItem {
            source: lane_id(source),
            data_revision: slot.data_revision,
            sample,
            time,
            frame_number,
            frame: slot.window.get(&sample).copied().unwrap_or_default(),
            serial,
            item,
        }
    }
}

/// A sample's time on the video clock and its frame number in its file. A frame-keyed file numbers its samples by
/// frame, and the video says when that frame is; a time-keyed file has the time, and its records' frame numbers are
/// not the video's.
fn sample_clock(
    keys: &SampleKeys,
    sample: u64,
    timeline: &Timeline,
) -> (Option<MediaTime>, Option<u64>) {
    let Ok(index) = usize::try_from(sample) else {
        return (None, None);
    };
    let frame_number = match &keys.times {
        Some(_) => None,
        None => keys
            .frames
            .as_ref()
            .and_then(|frames| frames.get(index))
            .map(|key| key.frame),
    };
    let time = match &keys.times {
        Some(times) => times.get(index),
        None => frame_number.and_then(|frame| timeline.time(frame)),
    };
    (time, frame_number)
}

/// The wire index of lane or source `index`; lanes beyond `u16::MAX` are not opened.
pub(crate) fn lane_id(index: usize) -> u16 {
    u16::try_from(index).unwrap_or(u16::MAX)
}

/// An error as one line for the host: the reason and, when it is about a file or a setting, which one.
pub(crate) fn describe(error: &UserError) -> String {
    use foundation::Location;
    match &error.location {
        Some(Location::Host(path)) => format!("{} ({})", error.reason, path.as_path().display()),
        Some(Location::Field(key)) => format!("{} ({key})", error.reason),
        Some(Location::Item(_)) | None => error.reason.clone(),
    }
}
