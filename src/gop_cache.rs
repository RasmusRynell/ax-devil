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
    sync::{Arc, Mutex, PoisonError},
};
use tokio::sync::watch;

/// Maximum compressed packet bytes held per open video (~17 minutes of 1080p@50fps H.264).
const GOP_CACHE_BUDGET_BYTES: usize = 256 * 1024 * 1024;
/// Maximum open container packet readers kept warm in the pool for concurrent GOP misses.
const MAX_POOLED_READERS: usize = 4;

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

struct CacheEntry {
    gop: Arc<CachedGop>,
    last_used: u64,
}

type LoadResult = Result<Arc<CachedGop>, UserError>;

#[derive(Default)]
struct CacheState {
    gops: HashMap<u64, CacheEntry>,
    in_flight: HashMap<u64, watch::Receiver<Option<LoadResult>>>,
    total_bytes: usize,
    tick: u64,
}

/// Shared compressed-GOP cache for one open container video.
pub struct GopCache {
    path: PathBuf,
    index: Arc<FrameIndex>,
    info: EncodedStreamInfo,
    wire_info: EncodedVideoWire,
    state: Arc<Mutex<CacheState>>,
    readers: Arc<Mutex<Vec<PacketReader>>>,
}

impl GopCache {
    /// Creates a cache for `path` backed by `index` and its probed `info`.
    pub fn new(path: PathBuf, index: Arc<FrameIndex>, info: EncodedStreamInfo) -> Self {
        let description_b64 = info.description.as_deref().map(encode_base64);
        let wire_info = EncodedVideoWire {
            codec: info.codec.clone(),
            description_b64,
            coded_width: info.coded_width,
            coded_height: info.coded_height,
            has_b_frames: info.has_b_frames,
        };
        Self {
            path,
            index,
            info,
            wire_info,
            state: Arc::new(Mutex::new(CacheState::default())),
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
        let mut rx = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(entry) = state.gops.get_mut(&keyframe) {
                let gop = Arc::clone(&entry.gop);
                state.tick = state.tick.wrapping_add(1);
                let tick = state.tick;
                if let Some(entry) = state.gops.get_mut(&keyframe) {
                    entry.last_used = tick;
                }
                return Ok(gop);
            }
            if let Some(existing) = state.in_flight.get(&keyframe) {
                existing.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                state.in_flight.insert(keyframe, rx.clone());
                let path = self.path.clone();
                let index = Arc::clone(&self.index);
                let readers = Arc::clone(&self.readers);
                let state_ref = Arc::clone(&self.state);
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

                    {
                        let mut guard = state_ref.lock().unwrap_or_else(PoisonError::into_inner);
                        if let Ok(ref gop) = result
                            && !guard.gops.contains_key(&keyframe)
                        {
                            guard.tick = guard.tick.wrapping_add(1);
                            let tick = guard.tick;
                            guard.total_bytes = guard.total_bytes.saturating_add(gop.bytes);
                            guard.gops.insert(
                                keyframe,
                                CacheEntry {
                                    gop: Arc::clone(gop),
                                    last_used: tick,
                                },
                            );
                            evict_lru(&mut guard);
                        }
                        guard.in_flight.remove(&keyframe);
                    }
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

fn evict_lru(state: &mut CacheState) {
    while state.total_bytes > GOP_CACHE_BUDGET_BYTES && state.gops.len() > 1 {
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
