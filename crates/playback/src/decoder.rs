use crate::source::{DECODE_WORKERS, MAX_DECODE_WORKERS};
use foundation::{CancelToken, FrameFailure, Keyframes, Timeline, UserError, VideoFrame};
use std::sync::Arc;

/// One open video decoder, owned by exactly one decode worker.
pub trait SpanDecoder: Send + 'static {
    /// Sequence id the next `next_frame` returns: `Some(0)` after open, `Some(k)` after `seek_to_keyframe(k)`,
    /// `Some(n + 1)` after returning frame `n`, `None` at the end of the stream.
    fn position(&self) -> Option<u64>;

    /// Positions on `keyframe`, a member of the source's keyframes. Output before it is discarded.
    fn seek_to_keyframe(&mut self, keyframe: u64) -> Result<(), UserError>;

    /// The next frame in presentation order, `Ok(None)` at the end of the stream. A failed frame is an `Err`
    /// carrying its sequence id when known; the decoder stays usable and moves past that frame.
    fn next_frame(&mut self) -> Result<Option<VideoFrame>, FrameFailure>;

    /// Advances past one preroll frame without needing its pixels. Returns `false` at the end of the stream.
    fn skip_frame(&mut self) -> Result<bool, FrameFailure>;
}

/// Opens one more decoder on the same video. Called on a decode worker, never on a UI or async thread.
///
/// The decoder must stop reading, and report the end of the stream, once the token is cancelled: the source cancels
/// it when it closes, so a decoder blocked in input is interrupted instead of outliving its viewers. The second
/// argument is how many decode threads the decoder may use (see [`decode_threads`]).
///
/// An error here is about the whole source, not a frame: it ends every viewer's session. It carries the file path
/// as its location.
pub type DecoderFactory =
    Arc<dyn Fn(&CancelToken, usize) -> Result<Box<dyn SpanDecoder>, UserError> + Send + Sync>;

/// FFmpeg fixes its thread count at open. The initial [`DECODE_WORKERS`] workers share cores across open sources
/// so single-viewer and synced-follower playback gets frame-parallel decoding on typical 8–12 core machines; extra
/// workers spawned lazily for >2 independent GOPs use a smaller share to limit oversubscription.
pub(crate) fn decode_threads(cores: usize, sources_open: usize, worker_index: usize) -> usize {
    let sources = sources_open.max(1);
    if worker_index < DECODE_WORKERS {
        (cores / sources / DECODE_WORKERS).clamp(1, 6)
    } else {
        (cores / sources / MAX_DECODE_WORKERS).clamp(1, 4)
    }
}

/// What the planner needs to know about a video.
#[derive(Clone, Debug)]
pub struct SourceSpec {
    /// Presentation time of every frame.
    pub timeline: Timeline,
    /// Frames where decoding can start.
    pub keyframes: Keyframes,
    /// Bytes one decoded frame takes in the cache.
    pub frame_bytes: usize,
}
