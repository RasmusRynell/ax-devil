//! Shared per-video cache of compressed GOP packets for WebCodecs remote streaming.
//!
//! Each GOP is demuxed from the container once (~0.5 ms), pre-serialized into binary `KIND_ENCODED_PACKET` envelopes
//! (`Bytes`), and shared zero-copy across all independent viewers. Concurrent misses on the same GOP are deduplicated
//! via single-flight notification.

use api_types::playback::{
    EncodedVideoWire, FLAG_FLUSH_DECODER, FLAG_KEYFRAME, FLAG_LAST_FRAME, FLAG_RESET_DECODER,
    envelope,
};
use bytes::Bytes;
use foundation::{CancelToken, ErrorCode, Interrupt, Keyframes, UserError};
use media::{EncodedStreamInfo, FrameIndex, PacketReader};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::watch;

/// Upper cap on the shared backend-wide compressed-GOP cache (~17 minutes of 1080p@50fps H.264).
const MAX_GOP_POOL_BUDGET_BYTES: usize = 256 * 1024 * 1024;
/// Maximum open container packet readers kept warm per video for concurrent GOP misses.
const MAX_POOLED_READERS: usize = 4;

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
}

/// Backend-wide compressed-GOP cache budget shared across all open videos.
pub struct GopCachePool {
    next_video_id: AtomicU64,
    state: Mutex<PoolState>,
}

impl GopCachePool {
    /// Creates a shared compressed-GOP pool with `budget` bytes.
    pub fn new(budget: usize) -> Arc<Self> {
        Arc::new(Self {
            next_video_id: AtomicU64::new(1),
            state: Mutex::new(PoolState {
                budget,
                total_bytes: 0,
                tick: 0,
                gops: HashMap::new(),
            }),
        })
    }

    /// Current byte budget of the pool.
    #[cfg(test)]
    pub fn budget(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .budget
    }

    /// Updates the pool's byte budget and evicts least-recently-used GOPs until within budget.
    pub fn set_budget(&self, budget: usize) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.budget = budget;
        evict_lru(&mut state);
    }

    fn allocate_video_id(&self) -> u64 {
        self.next_video_id.fetch_add(1, Ordering::Relaxed)
    }

    fn get(&self, video_id: u64, keyframe: u64) -> Option<Arc<CachedGop>> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let tick = state.tick.wrapping_add(1);
        let entry = state.gops.get_mut(&(video_id, keyframe))?;
        entry.last_used = tick;
        let gop = Arc::clone(&entry.gop);
        state.tick = tick;
        Some(gop)
    }

    fn insert(&self, video_id: u64, keyframe: u64, gop: Arc<CachedGop>) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.budget == 0 || state.gops.contains_key(&(video_id, keyframe)) {
            return;
        }
        state.tick = state.tick.wrapping_add(1);
        let tick = state.tick;
        state.total_bytes = state.total_bytes.saturating_add(gop.bytes);
        state.gops.insert(
            (video_id, keyframe),
            PoolEntry {
                gop,
                last_used: tick,
            },
        );
        evict_lru(&mut state);
    }

    fn remove_video(&self, video_id: u64) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let mut freed = 0usize;
        state.gops.retain(|&(vid, _), entry| {
            if vid == video_id {
                freed = freed.saturating_add(entry.gop.bytes);
                false
            } else {
                true
            }
        });
        state.total_bytes = state.total_bytes.saturating_sub(freed);
    }
}

type LoadResult = Result<Arc<CachedGop>, UserError>;
type InFlightMap = HashMap<u64, watch::Receiver<Option<LoadResult>>>;

/// Shared compressed-GOP cache for one open container video, backed by a backend-wide [`GopCachePool`].
pub struct GopCache {
    video_id: u64,
    path: PathBuf,
    index: Arc<FrameIndex>,
    info: EncodedStreamInfo,
    wire_info: EncodedVideoWire,
    pool: Arc<GopCachePool>,
    in_flight: Arc<Mutex<InFlightMap>>,
    readers: Arc<Mutex<Vec<PacketReader>>>,
}

impl Drop for GopCache {
    fn drop(&mut self) {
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
        let description_b64 = info.description.as_deref().map(encode_base64);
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
            in_flight: Arc::new(Mutex::new(HashMap::new())),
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
    /// Cache misses run in a cache-owned task so cancelling a single viewer's wait (for example when a `Want` or
    /// periodic tick fires) does not abort the shared demux or discard its cache insertion.
    pub async fn get(&self, keyframe: u64) -> Result<Arc<CachedGop>, UserError> {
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
                existing.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                in_flight.insert(keyframe, rx.clone());
                let video_id = self.video_id;
                let path = self.path.clone();
                let index = Arc::clone(&self.index);
                let readers = Arc::clone(&self.readers);
                let pool = Arc::clone(&self.pool);
                let in_flight_ref = Arc::clone(&self.in_flight);
                tokio::spawn(async move {
                    let result = tokio::task::spawn_blocking(move || {
                        demux_gop(&path, &index, &readers, keyframe)
                    })
                    .await
                    .unwrap_or_else(|_| {
                        Err(UserError::new(
                            ErrorCode::Internal,
                            "Demuxing a video GOP stopped unexpectedly",
                        ))
                    })
                    .map(Arc::new);

                    if let Ok(ref gop) = result {
                        pool.insert(video_id, keyframe, Arc::clone(gop));
                    }
                    in_flight_ref
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .remove(&keyframe);
                    let _ = tx.send(Some(result));
                });
                rx
            }
        };

        let _ = rx.wait_for(Option::is_some).await;
        rx.borrow().clone().unwrap_or_else(|| {
            Err(UserError::new(
                ErrorCode::Internal,
                "Demuxing a video GOP stopped unexpectedly",
            ))
        })
    }
}

fn demux_gop(
    path: &std::path::Path,
    index: &FrameIndex,
    readers: &Mutex<Vec<PacketReader>>,
    keyframe: u64,
) -> Result<CachedGop, UserError> {
    let cancel = CancelToken::new();
    let mut reader = {
        let mut pool = readers.lock().unwrap_or_else(PoisonError::into_inner);
        pool.pop()
    };
    if reader.is_none() {
        reader = Some(PacketReader::open(path, index, &cancel).map_err(interrupt_to_error)?);
    }
    let mut reader = reader.expect("reader initialized above");
    let raw = reader
        .read_gop(index, keyframe, &cancel)
        .map_err(interrupt_to_error)?;
    {
        let mut pool = readers.lock().unwrap_or_else(PoisonError::into_inner);
        if pool.len() < MAX_POOLED_READERS {
            pool.push(reader);
        }
    }
    let end_inclusive = index.keyframes().group_end(keyframe);
    let count = raw.len();
    let mut bytes = 0usize;
    let mut packets = Vec::with_capacity(count);
    for (idx, pkt) in raw.into_iter().enumerate() {
        let base_flags = if pkt.keyframe { FLAG_KEYFRAME } else { 0 }
            | if pkt.last { FLAG_LAST_FRAME } else { 0 };
        let wire =
            envelope::encoded_packet(pkt.sequence_id, pkt.timestamp_us, base_flags, &pkt.data);
        bytes = bytes.saturating_add(wire.len());
        let wire_reset = if idx == 0 {
            let buf = envelope::encoded_packet(
                pkt.sequence_id,
                pkt.timestamp_us,
                base_flags | FLAG_RESET_DECODER,
                &pkt.data,
            );
            bytes = bytes.saturating_add(buf.len());
            Some(buf)
        } else {
            None
        };
        let wire_flush = if idx + 1 == count {
            let buf = envelope::encoded_packet(
                pkt.sequence_id,
                pkt.timestamp_us,
                base_flags | FLAG_FLUSH_DECODER,
                &pkt.data,
            );
            bytes = bytes.saturating_add(buf.len());
            Some(buf)
        } else {
            None
        };
        let wire_reset_flush = if idx == 0 && count == 1 {
            let buf = envelope::encoded_packet(
                pkt.sequence_id,
                pkt.timestamp_us,
                base_flags | FLAG_RESET_DECODER | FLAG_FLUSH_DECODER,
                &pkt.data,
            );
            bytes = bytes.saturating_add(buf.len());
            Some(buf)
        } else {
            None
        };
        packets.push(CachedPacket {
            sequence_id: pkt.sequence_id,
            wire,
            wire_reset,
            wire_flush,
            wire_reset_flush,
        });
    }
    Ok(CachedGop {
        keyframe,
        end_inclusive,
        packets: Arc::from(packets),
        bytes,
    })
}

fn evict_lru(state: &mut PoolState) {
    while state.total_bytes > state.budget && !state.gops.is_empty() {
        let Some((&oldest_key, _)) = state.gops.iter().min_by_key(|(_, entry)| entry.last_used)
        else {
            break;
        };
        if let Some(removed) = state.gops.remove(&oldest_key) {
            state.total_bytes = state.total_bytes.saturating_sub(removed.gop.bytes);
        }
    }
}

fn interrupt_to_error(interrupt: Interrupt<UserError>) -> UserError {
    match interrupt {
        Interrupt::Failed(error) => error,
        Interrupt::Cancelled => UserError::new(ErrorCode::VideoClosed, "The video was closed"),
    }
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}
