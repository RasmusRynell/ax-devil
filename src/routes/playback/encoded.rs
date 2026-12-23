//! Per-viewer compressed GOP packet feeder for WebCodecs remote streaming.
//!
//! Feeds pre-serialized `KIND_ENCODED_PACKET` envelopes from the video's shared [`GopCache`] to one viewer without
//! waking server-side FFmpeg decode workers. Handles forward playback, contiguous GOP transitions, mid-GOP B-frame
//! reorder tails, GOP-end/EOF flushes, and seek resets.

use crate::gop_cache::{CachedGop, GopCache};
use axum::extract::ws::Message;
use foundation::UserError;
use playback::Want;
use std::sync::Arc;

struct ActiveGop {
    gop: Arc<CachedGop>,
    next_idx: usize,
    flushed: bool,
}

/// Streams compressed GOP packets for one viewer from a shared [`GopCache`].
pub(super) struct EncodedFeeder {
    cache: Arc<GopCache>,
    last: u64,
    has_b_frames: u64,
    want: Option<Want>,
    /// Earliest frame still guaranteed to be kept by the client in the current continuous run.
    evicted_before: u64,
    /// Previous `win_hi`, used to detect upper-window shrinks (e.g. pause near frame 0).
    prev_win_hi: u64,
    /// Lowest `win_hi` observed after an upper-window shrink (`u64::MAX` when no shrink is pending).
    evicted_after: u64,
    /// Highest frame sequence ID sent since the last decoder reset.
    max_sent_seq: Option<u64>,
    active: Option<ActiveGop>,
    /// Next keyframe to load when `active` is `None`.
    pending_keyframe: Option<u64>,
    /// Whether the next packet sent must carry `FLAG_RESET_DECODER`.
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
            evicted_before: 0,
            prev_win_hi: 0,
            evicted_after: u64::MAX,
            max_sent_seq: None,
            active: None,
            pending_keyframe: None,
            need_reset: false,
        }
    }

    /// Resets feeder state (e.g. when switching back from `Follow` to `Own`).
    pub(super) fn reset(&mut self) {
        self.evicted_after = u64::MAX;
        self.max_sent_seq = None;
        self.active = None;
        self.pending_keyframe = None;
        self.need_reset = true;
    }

    /// Updates the viewer's demanded frame window.
    pub(super) fn set_want(&mut self, want: Want) {
        let (win_lo, win_hi) = window_bounds(want, self.last);
        let first = self.want.is_none();
        self.want = Some(want);

        if first {
            self.evicted_before = win_lo;
            self.prev_win_hi = win_hi;
            self.evicted_after = u64::MAX;
            self.max_sent_seq = None;
            self.pending_keyframe = Some(self.cache.keyframes().at_or_before(win_lo));
            self.active = None;
            self.need_reset = false;
            return;
        }

        // Track upper-window shrinks: the client's FrameBuffer evicts frames > win_hi, so if the window later expands
        // past that point and we had already sent frames beyond it, we must replay from the evicted boundary.
        if win_hi < self.prev_win_hi {
            self.evicted_after = self.evicted_after.min(win_hi);
        }
        self.prev_win_hi = win_hi;

        // Backward movement past frames the client may have evicted (or a seek whose entire window lies before the
        // currently active GOP) requires re-decoding from that GOP's keyframe.
        let window_before_active = self
            .active
            .as_ref()
            .is_some_and(|active| win_hi < active.gop.keyframe);
        if win_lo < self.evicted_before || window_before_active {
            self.evicted_before = win_lo;
            self.evicted_after = u64::MAX;
            self.max_sent_seq = None;
            self.active = None;
            self.pending_keyframe = Some(self.cache.keyframes().at_or_before(win_lo));
            self.need_reset = true;
            return;
        }

        self.evicted_before = win_lo;

        // Window expanded back across frames that were previously sent and evicted when win_hi shrank (e.g. pause
        // then resume near frame 0 without moving win_lo).
        if win_hi > self.evicted_after {
            let boundary = self.evicted_after;
            self.evicted_after = u64::MAX;
            if self.max_sent_seq.is_some_and(|sent| sent > boundary) {
                let replay_from = boundary.saturating_add(1).max(win_lo);
                self.max_sent_seq = None;
                self.active = None;
                self.pending_keyframe = Some(self.cache.keyframes().at_or_before(replay_from));
                self.need_reset = true;
                return;
            }
        }

        // Forward jump past the currently active GOP: if we finished this GOP and landed in its immediate successor,
        // advance contiguously without resetting the decoder; otherwise skip directly to the target GOP with a reset.
        if let Some(active) = &self.active {
            let next_gop_start = active.gop.end_inclusive.saturating_add(1);
            if win_lo >= next_gop_start {
                let target_kf = self.cache.keyframes().at_or_before(win_lo);
                let contiguous =
                    target_kf == next_gop_start && active.next_idx >= active.gop.packets.len();
                self.active = None;
                self.pending_keyframe = Some(target_kf);
                if !contiguous {
                    self.need_reset = true;
                }
                return;
            }
        } else if let Some(pending_kf) = self.pending_keyframe {
            let target_kf = self.cache.keyframes().at_or_before(win_lo);
            if target_kf > pending_kf || win_hi < pending_kf {
                self.pending_keyframe = Some(target_kf);
                self.need_reset = true;
                return;
            }
        }

        // If we already finished the previous GOP and the window now reaches into the next GOP, queue it contiguously.
        if self.active.is_none() && self.pending_keyframe.is_none() && win_hi <= self.last {
            self.pending_keyframe = Some(self.cache.keyframes().at_or_before(win_lo));
            self.need_reset = true;
        }
    }

    /// Produces the next compressed packet `(sequence_id, ws_message)` needed for the current `Want`, or pends until
    /// `set_want` advances the window.
    pub(super) async fn next_packet(&mut self) -> Result<(u64, Message), UserError> {
        loop {
            let Some(want) = self.want else {
                std::future::pending::<()>().await;
                unreachable!();
            };
            let (_win_lo, win_hi) = window_bounds(want, self.last);

            // Load a queued GOP if none is active.
            if self.active.is_none() {
                let Some(kf) = self.pending_keyframe else {
                    std::future::pending::<()>().await;
                    unreachable!();
                };
                if kf > win_hi || kf > self.last {
                    std::future::pending::<()>().await;
                    unreachable!();
                }
                let gop = self.cache.get(kf).await?;
                self.pending_keyframe = None;
                self.active = Some(ActiveGop {
                    gop,
                    next_idx: 0,
                    flushed: false,
                });
            }

            let active = self.active.as_mut().expect("active GOP loaded above");
            let total = active.gop.packets.len();
            if total == 0 {
                let next_kf = active.gop.end_inclusive.saturating_add(1);
                self.active = None;
                if next_kf <= win_hi && next_kf <= self.last {
                    self.pending_keyframe = Some(next_kf);
                    continue;
                }
                std::future::pending::<()>().await;
                unreachable!();
            }

            // Compute how many packets of this GOP we must send so every presentation frame <= win_hi is emitted
            // without flushing mid-GOP (offset + 1 packets for 0..=offset, plus has_b_frames for B-frame reordering).
            let stop_idx = if win_hi >= active.gop.end_inclusive {
                total
            } else {
                let offset = win_hi.saturating_sub(active.gop.keyframe);
                let needed = offset.saturating_add(1).saturating_add(self.has_b_frames);
                usize::try_from(needed).unwrap_or(total).min(total)
            };

            if active.next_idx < stop_idx {
                let idx = active.next_idx;
                let pkt = &active.gop.packets[idx];
                let is_first = idx == 0;
                let is_last = idx + 1 == total;
                // Flush at the end of a GOP when the window stops inside this GOP (including EOF) so B-frames
                // trapped in the decoder's reorder buffer are emitted immediately. The next packet sent will
                // always be a keyframe (either the next GOP or a seek target), satisfying WebCodecs' post-flush
                // keyframe requirement.
                let should_flush = is_last && win_hi <= active.gop.end_inclusive;

                let bytes = if is_first && self.need_reset {
                    self.need_reset = false;
                    if should_flush && total == 1 {
                        active.flushed = true;
                        pkt.wire_reset_flush
                            .clone()
                            .or_else(|| pkt.wire_reset.clone())
                            .unwrap_or_else(|| pkt.wire.clone())
                    } else {
                        pkt.wire_reset.clone().unwrap_or_else(|| pkt.wire.clone())
                    }
                } else if should_flush {
                    active.flushed = true;
                    pkt.wire_flush.clone().unwrap_or_else(|| pkt.wire.clone())
                } else {
                    if is_first {
                        self.need_reset = false;
                    }
                    pkt.wire.clone()
                };

                let seq = pkt.sequence_id;
                active.next_idx += 1;
                self.max_sent_seq = Some(self.max_sent_seq.map_or(seq, |prev| prev.max(seq)));
                return Ok((seq, Message::Binary(bytes)));
            }

            // All needed packets in this GOP have been sent. If the window reaches into the next GOP, advance.
            if active.next_idx >= total {
                let next_kf = active.gop.end_inclusive.saturating_add(1);
                if win_hi >= next_kf && next_kf <= self.last {
                    self.active = None;
                    self.pending_keyframe = Some(next_kf);
                    continue;
                }
            }

            // Caught up to the current Want window; wait for `set_want`.
            std::future::pending::<()>().await;
            unreachable!();
        }
    }
}

fn window_bounds(want: Want, last: u64) -> (u64, u64) {
    let playhead = want.playhead.min(last);
    let lo = playhead.saturating_sub(u64::from(want.behind));
    let hi = playhead.saturating_add(u64::from(want.ahead)).min(last);
    (lo, hi)
}
