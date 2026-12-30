//! Shared per-video cache of compressed GOP packets for WebCodecs remote streaming.
//!
//! Each GOP is demuxed from the container once (~0.5 ms), pre-serialized into binary `KIND_ENCODED_PACKET` envelopes
//! (`Bytes`), and shared zero-copy across all independent viewers. Concurrent misses on the same GOP are deduplicated
//! via single-flight notification.

use api_types::playback::{
    ENVELOPE_HEAD_BYTES, EncodedVideoWire, FLAG_FLUSH_DECODER, FLAG_KEYFRAME, FLAG_LAST_FRAME,
    FLAG_RESET_DECODER, envelope,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use bytes::Bytes;
use foundation::{CancelToken, ErrorCode, Interrupt, Keyframes, UserError};
use media::{EncodedStreamInfo, FrameIndex, PacketReader};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::{Semaphore, watch};

/// Upper cap on the shared backend-wide compressed-GOP cache (~17 minutes of 1080p@50fps H.264).
const MAX_GOP_POOL_BUDGET_BYTES: usize = 256 * 1024 * 1024;
/// Bound the memory one active group can hold even when the shared pool is much larger.
const MAX_GOP_BYTES: usize = 16 * 1024 * 1024;
/// Limit disk seeks and blocking threads across all videos, even when viewers seek independently.
const MAX_DEMUXERS: usize = 4;

/// Compressed-GOP cache budget derived from the backend's `playback.video_cache` allowance.
pub fn gop_budget_for(video_cache_bytes: usize) -> usize {
    (video_cache_bytes / 8).min(MAX_GOP_POOL_BUDGET_BYTES)
}

/// One pre-serialized compressed video packet in container decode order.
pub struct CachedPacket {
    /// Presentation-order frame index.
    pub sequence_id: u64,
    /// Pre-built `KIND_ENCODED_PACKET` binary envelope (standard flags).
    pub wire: Bytes,
    /// Pre-built envelope with `FLAG_RESET_DECODER` set (present on packet 0 of each GOP).
    pub wire_reset: Option<Bytes>,
    /// Pre-built envelope with `FLAG_FLUSH_DECODER` set (present on the final packet of each GOP).
    pub wire_flush: Option<Bytes>,
    /// Pre-built envelope with both `FLAG_RESET_DECODER` and `FLAG_FLUSH_DECODER` (present on 1-frame GOPs).
    pub wire_reset_flush: Option<Bytes>,
}

/// All compressed packets of one GOP in container decode order, pre-serialized for zero-copy fan-out.
pub struct CachedGop {
    /// First presentation frame (`sequence_id`) of this GOP.
    pub keyframe: u64,
    /// Last presentation frame (`sequence_id`, inclusive) of this GOP.
    pub end_inclusive: u64,
    /// Packets in container decode order.
    pub packets: Arc<[CachedPacket]>,
    /// Approximate memory footprint in bytes.
    pub bytes: usize,
}

struct PoolEntry {
    gop: Arc<CachedGop>,
    last_used: u64,
}

struct PoolState {
    budget: usize,
    total_bytes: usize,
    tick: u64,
    gops: HashMap<(u64, u64), PoolEntry>,
    /// Strictly increasing recency tick to `(video_id, keyframe)` for O(log N) LRU eviction.
    lru: BTreeMap<u64, (u64, u64)>,
}

/// Backend-wide compressed-GOP cache budget shared across all open videos.
pub struct GopCachePool {
    next_video_id: AtomicU64,
    demuxers: Arc<Semaphore>,
    state: Mutex<PoolState>,
}

impl GopCachePool {
    /// Creates a shared compressed-GOP pool with `budget` bytes.
    pub fn new(budget: usize) -> Arc<Self> {
        Arc::new(Self {
            next_video_id: AtomicU64::new(1),
            demuxers: Arc::new(Semaphore::new(MAX_DEMUXERS)),
            state: Mutex::new(PoolState {
                budget,
                total_bytes: 0,
                tick: 0,
                gops: HashMap::new(),
                lru: BTreeMap::new(),
            }),
        })
    }

    /// Current byte budget of the pool.
    pub fn budget(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .budget
    }

    /// Updates the pool's byte budget and evicts least-recently-used GOPs until within budget.
    pub fn set_budget(&self, budget: usize) {
        let evicted = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            state.budget = budget;
            evict_lru(&mut state)
        };
        drop(evicted);
    }

    fn allocate_video_id(&self) -> u64 {
        self.next_video_id.fetch_add(1, Ordering::Relaxed)
    }

    fn get(&self, video_id: u64, keyframe: u64) -> Option<Arc<CachedGop>> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let key = (video_id, keyframe);
        let tick = state.tick.wrapping_add(1);
        let (old_tick, gop) = {
            let entry = state.gops.get_mut(&key)?;
            let old_tick = entry.last_used;
            entry.last_used = tick;
            (old_tick, Arc::clone(&entry.gop))
        };
        state.lru.remove(&old_tick);
        state.lru.insert(tick, key);
        state.tick = tick;
        Some(gop)
    }

    fn insert(&self, video_id: u64, gop: CachedGop) -> LoadResult {
        let (result, evicted) = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            // A setting change may have shrunk the pool during I/O. Never hand out uncached copies.
            if gop.bytes > state.budget {
                return Err(gop_too_large());
            }
            let gop = Arc::new(gop);
            let key = (video_id, gop.keyframe);
            state.tick = state.tick.wrapping_add(1);
            let tick = state.tick;
            let mut evicted = Vec::new();
            if let Some(prev) = state.gops.insert(
                key,
                PoolEntry {
                    gop: Arc::clone(&gop),
                    last_used: tick,
                },
            ) {
                state.lru.remove(&prev.last_used);
                state.total_bytes = state.total_bytes.saturating_sub(prev.gop.bytes);
                evicted.push(prev.gop);
            }
            state.lru.insert(tick, key);
            state.total_bytes = state.total_bytes.saturating_add(gop.bytes);
            evicted.extend(evict_lru(&mut state));
            (Ok(gop), evicted)
        };
        drop(evicted);
        result
    }

    fn remove_video(&self, video_id: u64) {
        let removed = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let mut freed = 0usize;
            let mut removed = Vec::new();
            let mut stale_ticks = Vec::new();
            state.gops.retain(|&(vid, _), entry| {
                if vid == video_id {
                    freed = freed.saturating_add(entry.gop.bytes);
                    stale_ticks.push(entry.last_used);
                    removed.push(Arc::clone(&entry.gop));
                    false
                } else {
                    true
                }
            });
            for tick in stale_ticks {
                state.lru.remove(&tick);
            }
            state.total_bytes = state.total_bytes.saturating_sub(freed);
            removed
        };
        drop(removed);
    }
}

type LoadResult = Result<Arc<CachedGop>, UserError>;
type InFlightMap = HashMap<u64, watch::Sender<Option<LoadResult>>>;

/// Shared compressed-GOP cache for one open container video, backed by a backend-wide [`GopCachePool`].
pub struct GopCache {
    video_id: u64,
    path: PathBuf,
    index: Arc<FrameIndex>,
    info: EncodedStreamInfo,
    wire_info: EncodedVideoWire,
    pool: Arc<GopCachePool>,
    in_flight: Mutex<InFlightMap>,
    cancel: CancelToken,
    readers: Arc<Mutex<Vec<PacketReader>>>,
}

impl Drop for GopCache {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.pool.remove_video(self.video_id);
    }
}

impl GopCache {
    /// Creates a cache for `path` backed by `index`, its probed `info`, and the shared `pool`.
    pub fn new(
        path: PathBuf,
        index: Arc<FrameIndex>,
        info: EncodedStreamInfo,
        pool: Arc<GopCachePool>,
    ) -> Self {
        let description_b64 = info
            .description
            .as_deref()
            .map(|bytes| STANDARD.encode(bytes));
        let wire_info = EncodedVideoWire {
            codec: info.codec.clone(),
            description_b64,
            coded_width: info.coded_width,
            coded_height: info.coded_height,
            has_b_frames: info.has_b_frames,
        };
        let video_id = pool.allocate_video_id();
        Self {
            video_id,
            path,
            index,
            info,
            wire_info,
            pool,
            in_flight: Mutex::new(HashMap::new()),
            cancel: CancelToken::new(),
            readers: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// The probed codec stream metadata.
    pub fn info(&self) -> &EncodedStreamInfo {
        &self.info
    }

    /// The wire description sent in `ServerMessage::Opened.encoded`.
    pub fn wire_info(&self) -> EncodedVideoWire {
        self.wire_info.clone()
    }

    /// The video's keyframe index.
    pub fn keyframes(&self) -> &Keyframes {
        self.index.keyframes()
    }

    /// Whether the viewer's advertised WebCodecs codec families include this video's codec family.
    pub fn supports_client(&self, webcodecs: &[String]) -> bool {
        let wanted = self.info.family.as_str();
        webcodecs.iter().any(|family| family == wanted)
    }

    /// Returns the cached compressed GOP starting at `keyframe`, demuxing it once on miss.
    ///
    /// A queued read needs at least one waiting viewer. Once running it populates the cache even if a new
    /// window report or periodic tick interrupts a viewer's wait.
    pub async fn get(self: &Arc<Self>, keyframe: u64) -> LoadResult {
        if let Some(gop) = self.pool.get(self.video_id, keyframe) {
            return Ok(gop);
        }
        let mut rx = {
            let mut in_flight = self
                .in_flight
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(gop) = self.pool.get(self.video_id, keyframe) {
                return Ok(gop);
            }
            if let Some(existing) = in_flight.get(&keyframe) {
                existing.subscribe()
            } else {
                let (tx, rx) = watch::channel(None);
                in_flight.insert(keyframe, tx.clone());
                self.start_load(keyframe, tx);
                rx
            }
        };

        let result = rx
            .wait_for(Option::is_some)
            .await
            .map_err(|_| demux_failed())?;
        result.clone().ok_or_else(demux_failed)?
    }

    fn start_load(self: &Arc<Self>, keyframe: u64, tx: watch::Sender<Option<LoadResult>>) {
        let owner = Arc::downgrade(self);
        let slots = Arc::clone(&self.pool.demuxers);
        tokio::spawn(async move {
            let acquire = slots.acquire_owned();
            tokio::pin!(acquire);
            let permit = loop {
                tokio::select! {
                    biased;
                    _ = tx.closed() => {
                        let Some(cache) = owner.upgrade() else { return };
                        let mut pending = cache.in_flight.lock().unwrap_or_else(PoisonError::into_inner);
                        // A viewer may have resubscribed since the wake. Keep its place in line.
                        if tx.is_closed() {
                            pending.remove(&keyframe);
                            return;
                        }
                    }
                    Ok(permit) = &mut acquire => break permit,
                }
            };
            let Some(cache) = owner.upgrade() else { return };
            let path = cache.path.clone();
            let index = Arc::clone(&cache.index);
            let readers = Arc::clone(&cache.readers);
            let cancel = cache.cancel.clone();
            let budget = cache.pool.budget().min(MAX_GOP_BYTES);
            drop(cache);
            let result = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                demux_gop(&path, &index, &readers, keyframe, budget, &cancel)
            })
            .await
            .unwrap_or_else(|_| Err(demux_failed()));

            // Never keep a closed video alive during I/O or reinsert its packets after eviction.
            if let Some(cache) = owner.upgrade() {
                let result = result.and_then(|gop| cache.pool.insert(cache.video_id, gop));
                cache
                    .in_flight
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(&keyframe);
                let _ = tx.send(Some(result));
            }
        });
    }
}

fn demux_failed() -> UserError {
    UserError::new(
        ErrorCode::Internal,
        "Demuxing a video GOP stopped unexpectedly",
    )
}

fn gop_too_large() -> UserError {
    UserError::new(
        ErrorCode::UnsupportedFormat,
        "The compressed video group exceeds the cache allowance",
    )
}

fn demux_gop(
    path: &std::path::Path,
    index: &FrameIndex,
    readers: &Mutex<Vec<PacketReader>>,
    keyframe: u64,
    budget: usize,
    cancel: &CancelToken,
) -> Result<CachedGop, UserError> {
    if budget == 0 {
        return Err(gop_too_large());
    }
    cancel
        .check()
        .map_err(|_| interrupt_to_error(Interrupt::Cancelled))?;
    let warm = readers.lock().unwrap_or_else(PoisonError::into_inner).pop();
    let mut reader = match warm {
        Some(reader) => reader,
        None => PacketReader::open(path, index, cancel).map_err(interrupt_to_error)?,
    };
    let raw = reader
        .read_gop(index, keyframe, budget, cancel)
        .map_err(interrupt_to_error)?;
    readers
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push(reader);
    let end_inclusive = index.keyframes().group_end(keyframe);
    let count = raw.len();
    let mut bytes = size_of::<CachedGop>() + count * size_of::<CachedPacket>();
    if bytes > budget {
        return Err(gop_too_large());
    }
    let mut packets = Vec::with_capacity(count);
    for (idx, pkt) in raw.into_iter().enumerate() {
        let base_flags = if pkt.keyframe { FLAG_KEYFRAME } else { 0 }
            | if pkt.last { FLAG_LAST_FRAME } else { 0 };
        let mut encode = |flags| -> Result<Bytes, UserError> {
            bytes += usize::from(ENVELOPE_HEAD_BYTES) + pkt.data.len();
            if bytes > budget {
                return Err(gop_too_large());
            }
            Ok(envelope::encoded_packet(
                pkt.sequence_id,
                pkt.timestamp_us,
                base_flags | flags,
                &pkt.data,
            ))
        };
        packets.push(CachedPacket {
            sequence_id: pkt.sequence_id,
            wire: encode(0)?,
            wire_reset: (idx == 0).then(|| encode(FLAG_RESET_DECODER)).transpose()?,
            wire_flush: (idx + 1 == count)
                .then(|| encode(FLAG_FLUSH_DECODER))
                .transpose()?,
            wire_reset_flush: (count == 1)
                .then(|| encode(FLAG_RESET_DECODER | FLAG_FLUSH_DECODER))
                .transpose()?,
        });
    }
    Ok(CachedGop {
        keyframe,
        end_inclusive,
        packets: Arc::from(packets),
        bytes,
    })
}

fn evict_lru(state: &mut PoolState) -> Vec<Arc<CachedGop>> {
    let mut evicted = Vec::new();
    while state.total_bytes > state.budget {
        let Some((_, oldest_key)) = state.lru.pop_first() else {
            break;
        };
        if let Some(removed) = state.gops.remove(&oldest_key) {
            state.total_bytes = state.total_bytes.saturating_sub(removed.gop.bytes);
            evicted.push(removed.gop);
        }
    }
    evicted
}

fn interrupt_to_error(interrupt: Interrupt<UserError>) -> UserError {
    match interrupt {
        Interrupt::Failed(error) => error,
        Interrupt::Cancelled => UserError::new(ErrorCode::VideoClosed, "The video was closed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{Context, Waker};
    use std::time::Duration;

    fn cache() -> Arc<GopCache> {
        let path =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/video/cfr_h264_gop10_bf2.mp4");
        let input = media::VideoInput::File(path.clone());
        let index =
            FrameIndex::load_or_build(&input, None, &CancelToken::new(), &mut |_| {}).unwrap();
        let info = index.info().encoded.clone().unwrap();
        Arc::new(GopCache::new(
            path,
            Arc::new(index),
            info,
            GopCachePool::new(1 << 20),
        ))
    }

    #[tokio::test]
    async fn leaving_a_window_discards_its_queued_read_while_the_video_stays_open() {
        let cache = cache();
        let slots = &cache.pool.demuxers;
        let _busy = slots
            .acquire_many(slots.available_permits() as u32)
            .await
            .unwrap();
        {
            let mut request = std::pin::pin!(cache.get(0));
            assert!(
                request
                    .as_mut()
                    .poll(&mut Context::from_waker(Waker::noop()))
                    .is_pending()
            );
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while !cache.in_flight.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("an abandoned read must leave the queue without a free demuxer");
    }

    #[tokio::test]
    async fn a_group_must_fit_with_its_decoder_control_packets() {
        let cache = cache();
        let gop = cache.get(0).await.unwrap();
        let serialized = gop.packets.iter().map(|pkt| pkt.wire.len()).sum::<usize>()
            + gop
                .packets
                .first()
                .unwrap()
                .wire_reset
                .as_ref()
                .unwrap()
                .len()
            + gop
                .packets
                .last()
                .unwrap()
                .wire_flush
                .as_ref()
                .unwrap()
                .len();
        assert!(gop.bytes >= serialized);
        cache.pool.set_budget(serialized - 1);
        assert!(
            cache.get(0).await.is_err(),
            "use JPEG if the group cannot be shared"
        );
        cache.pool.set_budget(gop.bytes);
        assert!(cache.get(0).await.is_ok());
    }
}
