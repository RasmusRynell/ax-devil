//! Bounded shared worker pools for loading tracks and encoding samples across all viewers.
//!
//! Instead of spawning one OS thread per overlay source per viewer (which would be 3,000 threads for 250 viewers on
//! a 12-overlay video), `OverlayService` owns two small fixed-size worker pools:
//! - A **load pool** for `tracks.open` and `mean_item_bytes`, which may wait on disk or plugin subprocesses.
//! - An **encode pool** for `track.item_in`, which hits `scene-store`'s shared LRU cache and must never stall behind
//!   slow plugin loads. Each encode turn processes at most `READY_PER_SOURCE` items before re-queueing at the back,
//!   giving fair round-robin service across all viewers.

use std::{
    collections::{HashMap, VecDeque},
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Condvar, Mutex, OnceLock, PoisonError, Weak},
    thread,
};

use foundation::{ErrorCode, Interrupt, Timeline, UserError};
use handler_api::OverlayRef;
use scene::{
    Coverage, MatchBasis,
    matching::{Alignment, MatchPolicy, Tolerance, alignment},
};
use scene_store::{Admission, TrackRead, TrackSnapshot};

use crate::{
    sources::TrackSource,
    state::{Load, READY_PER_SOURCE, Shared, describe},
};

/// Bounded worker queue shared by every viewer of an [`crate::OverlayService`].
struct WorkerQueue<J> {
    name: &'static str,
    size: usize,
    started: OnceLock<()>,
    inner: Arc<QueueInner<J>>,
}

struct QueueInner<J> {
    state: Mutex<QueueState<J>>,
    cv: Condvar,
}

struct QueueState<J> {
    jobs: VecDeque<J>,
    closed: bool,
}

impl<J: Send + 'static> WorkerQueue<J> {
    fn new(name: &'static str, size: usize) -> Self {
        Self {
            name,
            size: size.max(1),
            started: OnceLock::new(),
            inner: Arc::new(QueueInner {
                state: Mutex::new(QueueState {
                    jobs: VecDeque::new(),
                    closed: false,
                }),
                cv: Condvar::new(),
            }),
        }
    }

    fn ensure_started(&self, run: fn(J)) {
        self.started.get_or_init(|| {
            for index in 0..self.size {
                let inner = Arc::clone(&self.inner);
                let spawned = thread::Builder::new()
                    .name(format!("{}-{index}", self.name))
                    .spawn(move || worker_loop(&inner, run));
                if let Err(error) = spawned {
                    tracing::error!("cannot start {} worker {index}: {error}", self.name);
                }
            }
        });
    }

    fn push(&self, job: J, run: fn(J)) {
        self.ensure_started(run);
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if state.closed {
            return;
        }
        state.jobs.push_back(job);
        drop(state);
        self.inner.cv.notify_one();
    }
}

impl<J> Drop for WorkerQueue<J> {
    fn drop(&mut self) {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        state.closed = true;
        state.jobs.clear();
        drop(state);
        self.inner.cv.notify_all();
    }
}

fn worker_loop<J>(inner: &QueueInner<J>, run: fn(J)) {
    loop {
        let job = {
            let mut state = inner.state.lock().unwrap_or_else(PoisonError::into_inner);
            loop {
                if let Some(job) = state.jobs.pop_front() {
                    break job;
                }
                if state.closed {
                    return;
                }
                state = inner.cv.wait(state).unwrap_or_else(PoisonError::into_inner);
            }
        };
        run(job);
    }
}

struct LoadJob {
    shared: Weak<Shared>,
    tracks: Arc<dyn TrackSource>,
    source: usize,
    overlay: OverlayRef,
    admission: Admission,
}

struct EncodeJob {
    shared: Weak<Shared>,
    source: usize,
}

/// Maximum cached alignments kept across viewers before stale entries are pruned.
const ALIGNMENT_CACHE_LIMIT: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct AlignmentKey {
    snapshot_ptr: usize,
    timeline_ptr: usize,
    timeline_len: u64,
    coverage: u8,
    basis: Option<MatchBasis>,
    tolerance_us: Option<i64>,
}

struct CachedAlignment {
    snapshot: Weak<TrackSnapshot>,
    timeline: Timeline,
    alignment: Alignment,
}

impl AlignmentKey {
    fn new(
        snapshot: &Arc<TrackSnapshot>,
        coverage: Coverage,
        timeline: &Timeline,
        matching: &MatchPolicy,
    ) -> Self {
        Self {
            snapshot_ptr: Arc::as_ptr(snapshot) as usize,
            timeline_ptr: timeline.as_slice().as_ptr() as usize,
            timeline_len: timeline.len(),
            coverage: match coverage {
                Coverage::Sparse => 0,
                Coverage::Dense => 1,
            },
            basis: matching.basis,
            tolerance_us: match matching.tolerance {
                Tolerance::Exact => None,
                Tolerance::PreviousWithin(time) => Some(time.as_us()),
            },
        }
    }
}

/// Shared worker pools for an [`crate::OverlayService`].
pub(crate) struct Pool {
    loads: WorkerQueue<LoadJob>,
    encodes: WorkerQueue<EncodeJob>,
    alignments: Mutex<HashMap<AlignmentKey, CachedAlignment>>,
}

impl Pool {
    pub(crate) fn new() -> Self {
        let cores = thread::available_parallelism().map_or(4, std::num::NonZero::get);
        let workers = cores.clamp(4, 8);
        Self {
            loads: WorkerQueue::new("overlays-load", workers),
            encodes: WorkerQueue::new("overlays-encode", workers),
            alignments: Mutex::new(HashMap::new()),
        }
    }

    /// Computes or returns the cached [`Alignment`] for `(snapshot, coverage, timeline, matching)`.
    ///
    /// Viewers watching the same video share the same `Arc<TrackSnapshot>` and `Timeline` backing slice, so 1,000
    /// viewers × 12 lanes scan the timeline 12 times instead of 12,000 times. The cache holds `Weak<TrackSnapshot>`
    /// and a `Timeline` handle and verifies `Arc::ptr_eq` on lookup so pointer reuse cannot return a stale entry.
    pub(crate) fn alignment(
        &self,
        snapshot: &Arc<TrackSnapshot>,
        coverage: Coverage,
        timeline: &Timeline,
        matching: &MatchPolicy,
    ) -> Alignment {
        let key = AlignmentKey::new(snapshot, coverage, timeline, matching);
        {
            let cache = self
                .alignments
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(entry) = cache.get(&key)
                && entry
                    .snapshot
                    .upgrade()
                    .is_some_and(|held| Arc::ptr_eq(&held, snapshot))
                && entry.timeline.as_slice().as_ptr() == timeline.as_slice().as_ptr()
                && entry.timeline.len() == timeline.len()
            {
                return entry.alignment;
            }
        }
        let computed = alignment(&snapshot.keys, coverage, timeline, matching);
        let mut cache = self
            .alignments
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if cache.len() >= ALIGNMENT_CACHE_LIMIT {
            cache.retain(|_, entry| entry.snapshot.strong_count() > 0);
            if cache.len() >= ALIGNMENT_CACHE_LIMIT {
                cache.clear();
            }
        }
        cache.insert(
            key,
            CachedAlignment {
                snapshot: Arc::downgrade(snapshot),
                timeline: timeline.clone(),
                alignment: computed,
            },
        );
        computed
    }

    pub(crate) fn spawn_load(
        &self,
        shared: &Arc<Shared>,
        tracks: Arc<dyn TrackSource>,
        source: usize,
        overlay: OverlayRef,
        admission: Admission,
    ) {
        self.loads.push(
            LoadJob {
                shared: Arc::downgrade(shared),
                tracks,
                source,
                overlay,
                admission,
            },
            run_load_job,
        );
    }

    pub(crate) fn spawn_encode(&self, shared: &Arc<Shared>, source: usize) {
        self.encodes.push(
            EncodeJob {
                shared: Arc::downgrade(shared),
                source,
            },
            run_encode_job,
        );
    }
}

fn run_load_job(job: LoadJob) {
    let Some(shared) = job.shared.upgrade() else {
        return;
    };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        run_load(
            &shared,
            job.tracks.as_ref(),
            job.source,
            &job.overlay,
            job.admission,
        );
    }));
    if outcome.is_err() {
        shared.abort(&UserError::new(
            ErrorCode::Internal,
            "The overlays stopped unexpectedly",
        ));
    }
}

fn run_encode_job(job: EncodeJob) {
    let Some(shared) = job.shared.upgrade() else {
        return;
    };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        run_encode_batch(&shared, job.source);
    }));
    if outcome.is_err() {
        shared.abort(&UserError::new(
            ErrorCode::Internal,
            "The overlays stopped unexpectedly",
        ));
    }
}

/// Attaches an already-opened track and its measured mean item size to `source` without running the load pool.
pub(crate) fn attach_loaded(
    shared: &Arc<Shared>,
    source: usize,
    opened: Arc<dyn TrackRead>,
    mean: u32,
) {
    // Kept alive inside `state.sources[source].listener` until the viewer closes. Registered before the load is
    // recorded, so a publication in between is not missed.
    let listener: Arc<dyn Fn() + Send + Sync> = {
        let (shared, track) = (Arc::clone(shared), Arc::clone(&opened));
        Arc::new(move || published(&shared, source, &*track))
    };
    opened.on_change(Arc::downgrade(&listener));
    shared.update(|state| {
        if !state.closed && source < state.sources.len() {
            state.sources[source].listener = Some(listener);
        }
        state.finish_load(source, Ok((opened.clone(), mean)), &shared.timeline);
    });
}

/// Loads one source's track, records how it went, and schedules encoding if the viewer's window needs samples.
/// A cancelled load records nothing.
fn run_load(
    shared: &Arc<Shared>,
    tracks: &dyn TrackSource,
    source: usize,
    overlay: &OverlayRef,
    admission: Admission,
) {
    let opened = match tracks.open(overlay, admission, &shared.cancel) {
        Ok(track) => track,
        Err(Interrupt::Cancelled) => return,
        Err(Interrupt::Failed(error)) => {
            shared.update(|state| state.finish_load(source, Err(error), &shared.timeline));
            return;
        }
    };
    let mean = opened.mean_item_bytes(&shared.cancel);
    attach_loaded(shared, source, opened, mean);
    shared.align();
}

/// The track published more samples or ended; runs on its ingest thread. The item size is measured again only when
/// the samples were renumbered or the ingest ended, not at each publication.
fn published(shared: &Arc<Shared>, source: usize, track: &dyn TrackRead) {
    if shared.cancel.is_cancelled() {
        return;
    }
    let measure = shared.lock().remeasure(source, &track.snapshot());
    let mean = measure.then(|| track.mean_item_bytes(&shared.cancel));
    shared.update(|state| state.track_changed(source, mean, &shared.timeline));
    shared.align();
}

/// Encodes up to `READY_PER_SOURCE` urgent samples for `(shared, source)` and re-queues if more work remains.
fn run_encode_batch(shared: &Arc<Shared>, source: usize) {
    for _ in 0..READY_PER_SOURCE {
        let next = {
            let mut state = shared.lock();
            if state.closed {
                if let Some(slot) = state.sources.get_mut(source) {
                    slot.encode_scheduled = false;
                }
                return;
            }
            match state.next_encode(source) {
                Some((sample, data_revision)) => match &state.sources[source].load {
                    Load::Ready(track, held) => {
                        Some((sample, data_revision, Arc::clone(track), Arc::clone(held)))
                    }
                    _ => None,
                },
                None => {
                    if let Some(slot) = state.sources.get_mut(source) {
                        slot.encode_scheduled = false;
                    }
                    return;
                }
            }
        };
        let Some((sample, data_revision, track, snapshot)) = next else {
            let mut state = shared.lock();
            if let Some(slot) = state.sources.get_mut(source) {
                slot.encode_scheduled = false;
            }
            return;
        };
        let read = usize::try_from(sample).map(|index| track.item_in(&snapshot, index));
        let (item, problem) = match read {
            Ok(Ok(item)) => (item, None),
            Ok(Err(error)) => (track.empty_item(), Some(describe(&error))),
            Err(_) => (track.empty_item(), None),
        };
        {
            let mut state = shared.lock();
            state.finish_encode(source, data_revision, sample, item, problem);
        }
        shared.wake.notify_waiters();
    }
    // Fair round-robin: if the viewer is still open and has more samples in its window, yield to other viewers by
    // re-enqueueing at the back of the encode queue.
    let more = {
        let mut state = shared.lock();
        let has_more = !state.closed
            && state.sources.get(source).is_some_and(|slot| {
                matches!(slot.load, Load::Ready(..)) && !slot.window.is_empty()
            });
        if !has_more && let Some(slot) = state.sources.get_mut(source) {
            slot.encode_scheduled = false;
        }
        has_more
    };
    if more {
        shared.pool.spawn_encode(shared, source);
    }
}
