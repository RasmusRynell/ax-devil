//! The pure planner: which keyframe-group spans to decode, in which order.

use crate::window::prefetch_windows;
use crate::{FrameSet, SourceSpec};
use foundation::Keyframes;
use std::collections::BTreeMap;
use std::ops::RangeInclusive;

/// Which way the viewer is travelling; decides what is nearest and what is fetched first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Direction {
    /// Towards later frames.
    Forward,
    /// Towards earlier frames.
    Backward,
}

/// How urgent a viewer's frames are against the other viewers of the same source when the decode workers are busy.
/// Declared most urgent first, so the derived order is the planner's: lower is more urgent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Priority {
    /// Served before everyone else.
    High,
    /// Served after `High` and before `Low`.
    #[default]
    Normal,
    /// Served after everyone else.
    Low,
}

/// What one viewer needs around its playhead.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Want {
    /// The frame the viewer is on.
    pub playhead: u64,
    /// Frames its window keeps after the playhead.
    pub ahead: u32,
    /// Frames its window keeps before the playhead.
    pub behind: u32,
    /// The direction of travel.
    pub direction: Direction,
    /// How urgent this viewer's spans are against other viewers of the source.
    pub priority: Priority,
}

/// One decode job: start at `keyframe` (or read on from the decoder's position), cache the frames of `keep`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Span {
    /// Where decoding can start.
    pub keyframe: u64,
    /// The frames to cache, all inside the keyframe's group.
    pub keep: RangeInclusive<u64>,
}

/// Lower is more urgent: the playhead, then the direction of travel nearest first, then the other side.
pub type Rank = (u8, u64);

/// Lower is more urgent: the viewer's priority first, then its [`Rank`].
type Urgency = (Priority, Rank);

/// The urgency of `frame` for a viewer at `playhead` travelling `direction`; lower is more urgent. It is injective in
/// `frame`, so no two frames of one viewer tie.
pub fn rank(direction: Direction, playhead: u64, frame: u64) -> Rank {
    let distance = frame.abs_diff(playhead);
    if distance == 0 {
        (0, 0)
    } else if (frame > playhead) == (direction == Direction::Forward) {
        (1, distance)
    } else {
        (2, distance)
    }
}

/// The frame of `range` nearest `playhead`.
pub(crate) fn nearest(range: &RangeInclusive<u64>, playhead: u64) -> u64 {
    playhead.clamp(*range.start(), *range.end())
}

/// Whether a decoder at `position` should read on to `first` instead of seeking to its keyframe: it must not be
/// past it, and reading on must not decode a whole extra keyframe group.
pub(crate) fn reads_on(keyframes: &Keyframes, position: Option<u64>, first: u64) -> bool {
    let Some(position) = position else {
        return false;
    };
    if position > first {
        return false;
    }
    let target_key = keyframes.at_or_before(first);
    if position >= target_key {
        return true;
    }
    let position_key = keyframes.at_or_before(position);
    position > position_key && keyframes.after(position_key) == Some(target_key)
}

struct Group {
    first: u64,
    last: u64,
    urgency: Urgency,
}

/// Keyframe groups up to this many frames (e.g. all-intra codecs and image sequences) are coalesced into
/// aligned buckets of [`SHORT_SPAN_BUCKET`] frames so workers decode sequentially instead of seeking and flushing
/// the decoder on every frame.
const SHORT_GROUP_LIMIT: u64 = 4;
const SHORT_SPAN_BUCKET: u64 = 8;

/// The stable `(keyframe, end)` span partition that `frame` belongs to. Normal GOPs (`> SHORT_GROUP_LIMIT` frames)
/// keep their exact keyframe group; tiny/all-intra groups are coalesced within aligned `SHORT_SPAN_BUCKET` chunks.
fn span_group(keyframes: &Keyframes, frame: u64, last: u64) -> (u64, u64) {
    let keyframe = keyframes.at_or_before(frame);
    let end = keyframes.group_end(keyframe);
    if end.saturating_sub(keyframe) >= SHORT_GROUP_LIMIT {
        return (keyframe, end);
    }
    let bucket = (frame / SHORT_SPAN_BUCKET) * SHORT_SPAN_BUCKET;
    let bucket_end = (bucket + SHORT_SPAN_BUCKET - 1).min(last);
    // A group crossing the boundary belongs to neither batch, whichever frame was requested.
    if keyframe < bucket || end > bucket_end {
        return (keyframe, end);
    }
    let mut first_key = keyframe;
    while first_key > bucket {
        let prev = keyframes.at_or_before(first_key - 1);
        let prev_end = keyframes.group_end(prev);
        if prev >= bucket && prev_end.saturating_sub(prev) < SHORT_GROUP_LIMIT {
            first_key = prev;
        } else {
            break;
        }
    }
    let mut cur_key = keyframe;
    let mut span_end = end;
    while span_end < bucket_end {
        let Some(next) = keyframes.after(cur_key) else {
            break;
        };
        let next_end = keyframes.group_end(next);
        if next_end <= bucket_end && next_end.saturating_sub(next) < SHORT_GROUP_LIMIT {
            cur_key = next;
            span_end = next_end;
        } else {
            break;
        }
    }
    (first_key, span_end)
}

/// The spans that should exist now, most urgent first. For every want, the uncached frames of its prefetch window
/// (the send window scaled to `budget_frames`, shared equally among the wants) are grouped by keyframe group; each
/// group with missing frames gives one span from its first to its last missing frame, so a group is never decoded
/// twice for one pass; a group several wants need is as urgent as its most urgent want. `held` is every frame that
/// needs no decoding (cached, failed or already delivered). `in_flight` spans win ties, so equal work is never
/// swapped between workers.
pub(crate) fn plan(
    spec: &SourceSpec,
    wants: &[Want],
    budget_frames: usize,
    held: &FrameSet,
    in_flight: &[Span],
) -> Vec<Span> {
    let last = spec.timeline.last();
    let mut groups: BTreeMap<u64, Group> = BTreeMap::new();
    for (want, window) in wants
        .iter()
        .zip(prefetch_windows(spec, wants, budget_frames))
    {
        let playhead = want.playhead.min(last);
        for gap in held.gaps_in(window) {
            let mut start = *gap.start();
            while start <= *gap.end() {
                let (keyframe, group_end) = span_group(&spec.keyframes, start, last);
                let end = (*gap.end()).min(group_end);
                let urgency = (
                    want.priority,
                    rank(want.direction, playhead, nearest(&(start..=end), playhead)),
                );
                groups
                    .entry(keyframe)
                    .and_modify(|group| {
                        group.first = group.first.min(start);
                        group.last = group.last.max(end);
                        group.urgency = group.urgency.min(urgency);
                    })
                    .or_insert(Group {
                        first: start,
                        last: end,
                        urgency,
                    });
                start = end + 1;
            }
        }
    }
    let mut ranked: Vec<_> = groups
        .into_iter()
        .map(|(keyframe, group)| {
            let flying = in_flight.iter().any(|span| span.keyframe == keyframe);
            let key = (group.urgency, !flying, keyframe);
            let span = Span {
                keyframe,
                keep: group.first..=group.last,
            };
            (key, span)
        })
        .collect();
    ranked.sort_by_key(|(key, _)| *key);
    ranked.into_iter().map(|(_, span)| span).collect()
}
