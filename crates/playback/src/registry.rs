//! Sources shared by every viewer of the same video.

use crate::source::{DECODE_WORKERS, Source};
use crate::{CachePool, DecoderFactory, Session, SourceSpec, lock};
use foundation::{ErrorCode, HostPath, UserError};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;

/// Counts running decode threads, so shutdown can wait for them once, with one deadline.
#[derive(Default)]
struct Retired {
    running: Mutex<usize>,
    changed: Condvar,
}

struct Running(Arc<Retired>);

impl Retired {
    fn enter(self: &Arc<Self>) -> Running {
        *lock(&self.running) += 1;
        Running(Arc::clone(self))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        *lock(&self.0.running) -= 1;
        self.0.changed.notify_all();
    }
}

struct Entry<D> {
    source: Weak<Source>,
    details: Arc<D>,
}

impl<D> Entry<D> {
    fn attach(&self) -> Option<(Session, Arc<D>)> {
        let session = Session::join(&self.source.upgrade()?)?;
        Some((session, Arc::clone(&self.details)))
    }
}

struct Shared<D> {
    pool: Arc<CachePool>,
    sources: Mutex<HashMap<SourceKey, Entry<D>>>,
    retired: Arc<Retired>,
}

impl<D> Shared<D> {
    fn live(&self) -> Vec<Arc<Source>> {
        lock(&self.sources)
            .values()
            .filter_map(|entry| entry.source.upgrade())
            .collect()
    }

    /// Every source re-reads its cache share: another source joined or left, or the allowance changed.
    fn poke_all(&self) {
        for source in self.live() {
            source.poke();
        }
    }
}

/// The identity of a video, which the caller works out: viewers whose keys are equal share one source.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SourceKey {
    /// What makes the frames, such as the canonical path of a file or a sequence's pattern, start and rate.
    pub identity: String,
    /// The file or sequence pattern the errors of the registry and its sources carry.
    pub location: HostPath,
}

/// Open sources keyed by [`SourceKey`]. Each entry owns the caller's details for that opening of the video,
/// so retired workers cannot keep them registered after the last viewer leaves.
pub struct Registry<D> {
    shared: Arc<Shared<D>>,
}

impl<D: Send + Sync + 'static> Registry<D> {
    /// A registry whose sources share `pool`.
    pub fn new(pool: Arc<CachePool>) -> Self {
        Self {
            shared: Arc::new(Shared {
                pool,
                sources: Mutex::new(HashMap::new()),
                retired: Arc::new(Retired::default()),
            }),
        }
    }

    /// A new viewer and the details of the source it joined, when `key` is already open.
    pub fn attach(&self, key: &SourceKey) -> Option<(Session, Arc<D>)> {
        lock(&self.shared.sources).get(key)?.attach()
    }

    /// The open source's details without adding a viewer.
    pub fn details(&self, key: &SourceKey) -> Option<Arc<D>> {
        let sources = lock(&self.shared.sources);
        let entry = sources.get(key)?;
        let source = entry.source.upgrade()?;
        (!source.closed.load(Ordering::Acquire)).then(|| Arc::clone(&entry.details))
    }

    /// A viewer of the video `key`. Opens the source, starting its decode workers, unless it is already open, in
    /// which case the viewer joins the open one. Racing openers get the same source's [`Session::spec`] and details.
    pub fn open(
        &self,
        key: &SourceKey,
        spec: SourceSpec,
        factory: DecoderFactory,
        details: D,
    ) -> Result<(Session, Arc<D>), UserError> {
        let (source, session, details) = {
            let mut sources = lock(&self.shared.sources);
            if let Some(viewer) = sources.get(key).and_then(Entry::attach) {
                return Ok(viewer);
            }
            let source = Source::new(
                spec,
                factory,
                self.shared.pool.add_source(),
                key.location.clone(),
            );
            let me = Arc::downgrade(&source);
            let registry = Arc::downgrade(&self.shared);
            let own_key = key.clone();
            source.set_on_close(Box::new(move || {
                let Some(shared) = registry.upgrade() else {
                    return;
                };
                {
                    let mut sources = lock(&shared.sources);
                    if sources
                        .get(&own_key)
                        .is_some_and(|entry| entry.source.ptr_eq(&me))
                    {
                        sources.remove(&own_key);
                    }
                }
                shared.poke_all();
            }));
            let extra_source = Arc::downgrade(&source);
            let extra_registry = Arc::downgrade(&self.shared);
            source.set_spawn_extra(Box::new(move |index| {
                let (Some(worker_source), Some(shared)) =
                    (extra_source.upgrade(), extra_registry.upgrade())
                else {
                    return false;
                };
                let running = shared.retired.enter();
                std::thread::Builder::new()
                    .name(format!("playback-decode-{index}"))
                    .spawn(move || {
                        let _running = running;
                        worker_source.run_worker(index);
                    })
                    .is_ok()
            }));
            let details = Arc::new(details);
            sources.insert(
                key.clone(),
                Entry {
                    source: Arc::downgrade(&source),
                    details: Arc::clone(&details),
                },
            );
            let session = Session::join(&source);
            (source, session, details)
        };
        // Outside the registry lock: a failed start closes the source, which takes that lock.
        self.spawn_workers(&source)?;
        self.shared.poke_all();
        let session = session.ok_or_else(|| {
            UserError::new(ErrorCode::VideoClosed, "The video was closed while opening")
                .at(key.location.clone())
        })?;
        Ok((session, details))
    }

    fn spawn_workers(&self, source: &Arc<Source>) -> Result<(), UserError> {
        for index in 0..DECODE_WORKERS {
            let running = self.shared.retired.enter();
            let worker_source = Arc::clone(source);
            let spawned = std::thread::Builder::new()
                .name(format!("playback-decode-{index}"))
                .spawn(move || {
                    let _running = running;
                    worker_source.run_worker(index);
                });
            if let Err(error) = spawned {
                source.close();
                return Err(UserError::new(
                    ErrorCode::Internal,
                    format!("Cannot start the video decoder: {error}"),
                )
                .at(source.location.clone()));
            }
        }
        Ok(())
    }

    /// The bytes shared by the decoded frames of all sources.
    pub fn allowance(&self) -> usize {
        self.shared.pool.allowance()
    }

    /// Applies a new cache allowance to every open source at once.
    pub fn set_allowance(&self, bytes: usize) {
        self.shared.pool.set_allowance(bytes);
        self.shared.poke_all();
    }

    /// Decode threads still running, including those of closed sources that are finishing a frame.
    pub fn running_workers(&self) -> usize {
        *lock(&self.shared.retired.running)
    }

    /// Waits for every decode thread to end, up to `timeout`; true when none is left. Blocks: call it from a
    /// blocking thread, once, at shutdown. A decode that never returns costs only its own thread.
    pub fn wait_retired(&self, timeout: Duration) -> bool {
        let retired = &self.shared.retired;
        let guard = lock(&retired.running);
        let (guard, _) = retired
            .changed
            .wait_timeout_while(guard, timeout, |running| *running > 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard == 0
    }
}
