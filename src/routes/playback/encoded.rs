//! Per-viewer compressed GOP packet feeder for WebCodecs remote streaming.

use crate::gop_cache::{CachedGop, GopCache};
use axum::extract::ws::Message;
use foundation::{ErrorCode, UserError};
use playback::{Rank, Want, rank};
use std::sync::Arc;

struct ActiveGop {
    gop: Arc<CachedGop>,
    next_idx: usize,
    flushed: bool,
}

/// Streams compressed packets in container decode order from a shared GOP cache.
pub(super) struct EncodedFeeder {
    cache: Arc<GopCache>,
    last: u64,
    has_b_frames: u64,
    want: Option<Want>,
    /// Lowest upper bound to which the client has trimmed already sent frames.
    evicted_after: u64,
    max_sent_seq: u64,
    active: Option<ActiveGop>,
    need_reset: bool,
}

impl EncodedFeeder {
    /// Creates a feeder backed by `cache` for a video whose final frame index is `last`.
    pub(super) fn new(cache: Arc<GopCache>, last: u64) -> Self {
        let has_b_frames = u64::from(cache.info().has_b_frames);
        Self {
            cache,
            last,
            has_b_frames,
            want: None,
            evicted_after: last,
            max_sent_seq: 0,
            active: None,
            need_reset: false,
        }
    }

    /// Discards all decoder progress, including when a follower returns to their own view.
    pub(super) fn reset(&mut self) {
        self.want = None;
        self.evicted_after = self.last;
        self.max_sent_seq = 0;
        self.active = None;
        self.need_reset = true;
    }

    /// Updates the viewer's demanded frame window.
    pub(super) fn set_want(&mut self, want: Want) {
        if let Some(previous) = self.want {
            let (prev_lo, prev_hi) = window_bounds(previous, self.last);
            let (lo, hi) = window_bounds(want, self.last);
            if hi < prev_hi && self.max_sent_seq > hi {
                self.evicted_after = self.evicted_after.min(hi);
            }
            let discontinuous = self.active.as_ref().is_some_and(|active| {
                let gop = &active.gop;
                let complete = active.next_idx == gop.packets.len();
                if lo > gop.end_inclusive {
                    return !complete
                        || self.cache.keyframes().at_or_before(lo) != gop.end_inclusive + 1;
                }
                // A shrink can cancel the successor load with the last B-frames still in the decoder.
                hi < gop.keyframe || (complete && !active.flushed && hi <= gop.end_inclusive)
            });
            if lo < prev_lo || hi > self.evicted_after || discontinuous {
                // A reset also discards queued output *inside* the retained window. Restart at its
                // lower keyframe even when only the upper end was evicted.
                self.reset();
            }
        }
        self.want = Some(want);
    }

    /// The next GOP and packet offset. Keep the old GOP until the new one loads, so a cancelled
    /// cache wait cannot lose the overlap at an open GOP boundary.
    fn next_position(&self, want: Want) -> Option<(u64, usize)> {
        let (lo, hi) = window_bounds(want, self.last);
        let Some(active) = &self.active else {
            return Some((self.cache.keyframes().at_or_before(lo), 0));
        };
        let gop = &active.gop;
        if active.next_idx == gop.packets.len() {
            if hi <= gop.end_inclusive {
                return None;
            }
            let next = gop.end_inclusive + 1;
            // Each in-group frame occurs once. Any extra packets were references needed to decode
            // trailing B-frames and form the next group's prefix. A flush requires a fresh keyframe.
            let skip = if active.flushed {
                0
            } else {
                gop.packets.len() - (next - gop.keyframe) as usize
            };
            return Some((next, skip));
        }
        // Decode past the window by the reorder depth to emit every requested B-frame.
        let offset = hi.saturating_sub(gop.keyframe);
        (hi >= gop.end_inclusive
            || active.next_idx as u64 <= offset.saturating_add(self.has_b_frames))
        .then_some((gop.keyframe, active.next_idx))
    }

    /// Pre-roll and reorder packets needed to display the playhead inherit its priority over later
    /// lane data. A caught-up decoder leaves the lanes free to drain.
    pub(super) fn next_rank(&self) -> Option<Rank> {
        let want = self.want?;
        let (keyframe, index) = self.next_position(want)?;
        let frame = (keyframe + index as u64).saturating_sub(self.has_b_frames);
        Some(rank(
            want.direction,
            want.playhead,
            frame.max(want.playhead),
        ))
    }

    /// Sends one packet or waits for the next window change when this window is complete.
    pub(super) async fn next_packet(&mut self) -> Result<(u64, Message), UserError> {
        let Some(want) = self.want else {
            return std::future::pending().await;
        };
        let Some((keyframe, index)) = self.next_position(want) else {
            return std::future::pending().await;
        };
        let active = match &mut self.active {
            Some(active) if active.gop.keyframe == keyframe => active,
            slot => slot.insert(ActiveGop {
                gop: self.cache.get(keyframe).await?,
                next_idx: index,
                flushed: false,
            }),
        };
        let (_, hi) = window_bounds(want, self.last);
        let gop = &active.gop;
        let packet = gop.packets.get(index).ok_or_else(|| {
            UserError::new(ErrorCode::DecodeFailed, "Missing compressed video packet")
        })?;
        let flush = index + 1 == gop.packets.len() && hi <= gop.end_inclusive;
        let bytes = match (self.need_reset, flush) {
            (true, true) => packet.wire_reset_flush.as_ref(),
            (true, false) => packet.wire_reset.as_ref(),
            (false, true) => packet.wire_flush.as_ref(),
            (false, false) => Some(&packet.wire),
        }
        .ok_or_else(|| UserError::new(ErrorCode::Internal, "Missing decoder control flags"))?;

        self.need_reset = false;
        active.flushed = flush;
        active.next_idx += 1;
        self.max_sent_seq = self.max_sent_seq.max(packet.sequence_id);
        Ok((packet.sequence_id, Message::Binary(bytes.clone())))
    }
}

fn window_bounds(want: Want, last: u64) -> (u64, u64) {
    let playhead = want.playhead.min(last);
    let lo = playhead.saturating_sub(u64::from(want.behind));
    let hi = playhead.saturating_add(u64::from(want.ahead)).min(last);
    (lo, hi)
}
