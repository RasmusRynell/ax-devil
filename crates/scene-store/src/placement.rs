//! Placing a file's samples on one video's frames: which frame shows which sample under the lane's matching, so a run of
//! samples becomes the frames it is on screen.

use foundation::{CancelToken, Cancelled, Timeline};
use scene::Coverage;
use scene::matching::{MatchPolicy, SampleKeys, SelectCursor, Selection};

use crate::query::sorted;

/// How many frames between two checks of the cancel token.
const CANCEL_EVERY: u32 = 4096;
/// Group nearby breaks so even a shuffled file needs at most one extra pair per 512 edges.
const BREAK_GROUP: u32 = 512;

/// What every frame of a video shows of one overlay file, as the Overlay Lookup selects it.
///
/// Frames are `u32`: a video past `u32::MAX` frames is placed up to that frame.
pub struct Placement {
    frames: u32,
    /// (sample, frame) for each displayed sample's first and last frame, just once for a single frame.
    /// Sorted by sample, so each history run is one slice.
    edges: Box<[(u32, u32)]>,
    /// Inclusive ranges of edge indices that contain breaks in frame continuity.
    breaks: Box<[[u32; 2]]>,
    /// Whether sample order and frame order agree.
    ordered: bool,
}

impl Placement {
    /// About how much memory the placement holds. Each sample endpoint and group of breaks takes eight bytes.
    pub fn bytes(&self) -> usize {
        size_of_val(&*self.edges) + size_of_val(&*self.breaks)
    }

    /// Selects the sample of every frame of `timeline`. Cancellation is checked as it goes.
    pub fn new(
        keys: &SampleKeys,
        coverage: Coverage,
        timeline: &Timeline,
        policy: &MatchPolicy,
        cancel: &CancelToken,
    ) -> Result<Self, Cancelled> {
        let frames = u32::try_from(timeline.len()).unwrap_or(u32::MAX);
        let mut cursor = SelectCursor::new();
        let mut edges = Vec::new();
        for frame in 0..frames {
            if frame.is_multiple_of(CANCEL_EVERY) {
                cancel.check()?;
            }
            let Some(id) = timeline.frame(u64::from(frame)) else {
                break;
            };
            let Selection::Sample { index, .. } =
                cursor.select(keys, coverage, id, timeline, policy)
            else {
                continue;
            };
            // Each sample has one key. After expiry or a newer key, it cannot return.
            let sample = index as u32;
            match edges.as_mut_slice() {
                [.., (a, _), (b, end)] if *a == sample && *b == sample => *end = frame,
                _ => edges.push((sample, frame)),
            }
        }
        let ordered = edges.is_sorted();
        if !ordered {
            edges = sorted(edges, Ord::cmp, cancel)?;
        }
        let mut breaks: Vec<[u32; 2]> = Vec::new();
        for (index, pair) in edges.windows(2).enumerate() {
            let index = index as u32;
            if index.is_multiple_of(CANCEL_EVERY) {
                cancel.check()?;
            }
            if interrupted(pair) {
                match breaks.last_mut() {
                    Some([first, last]) if index - *first < BREAK_GROUP => *last = index + 1,
                    _ => breaks.push([index, index + 1]),
                }
            }
        }
        cancel.check()?;
        Ok(Self {
            frames,
            edges: edges.into_boxed_slice(),
            breaks: breaks.into_boxed_slice(),
            ordered,
        })
    }

    /// The frames showing the samples of `runs` (first and last sample of each), as spans of consecutive frames
    /// `[first, last]`. Spans that touch are one.
    pub(crate) fn spans(&self, runs: &[[u32; 2]]) -> Vec<[u32; 2]> {
        let mut spans = Vec::new();
        self.intervals(runs, |span| spans.push(span));
        if !self.ordered {
            spans.sort_unstable();
        }
        spans.dedup_by(|next, previous| {
            if previous[1] + 1 != next[0] {
                return false;
            }
            previous[1] = next[1];
            true
        });
        spans
    }

    /// The first and last frame showing any sample of `runs`, or `None` when no frame shows one.
    pub(crate) fn bounds(&self, runs: &[[u32; 2]]) -> Option<(u32, u32)> {
        if self.ordered {
            let mut frames = runs
                .iter()
                .flat_map(|&run| &self.edges[self.edge_range(run)])
                .map(|&(_, frame)| frame);
            let first = frames.next()?;
            return Some((first, frames.next_back().unwrap_or(first)));
        }
        let (mut first, mut last) = (u32::MAX, 0);
        self.intervals(runs, |[start, end]| {
            first = first.min(start);
            last = last.max(end);
        });
        (first <= last).then_some((first, last))
    }

    /// Visit each uninterrupted stretch in sample order. Only inspect the groups containing
    /// a blank frame or an inversion, skipping straight to the end of each ordered stretch.
    fn intervals(&self, runs: &[[u32; 2]], mut visit: impl FnMut([u32; 2])) {
        for &run in runs {
            let range = self.edge_range(run);
            if range.is_empty() {
                continue;
            }
            let mut first = self.edges[range.start].1;
            let from = self
                .breaks
                .partition_point(|&[_, end]| end as usize <= range.start);
            for &[start, end] in &self.breaks[from..] {
                let lo = range.start.max(start as usize);
                let hi = (range.end - 1).min(end as usize);
                if lo >= hi {
                    break;
                }
                for pair in self.edges[lo..=hi].windows(2) {
                    if interrupted(pair) {
                        visit([first, pair[0].1]);
                        first = pair[1].1;
                    }
                }
            }
            visit([first, self.edges[range.end - 1].1]);
        }
    }

    fn edge_range(&self, [first, last]: [u32; 2]) -> std::ops::Range<usize> {
        let start = self.edges.partition_point(|&(sample, _)| sample < first);
        let stop = self.edges.partition_point(|&(sample, _)| sample <= last);
        start..stop
    }

    /// The frames of `spans` for a strip of at most `bins` marks: gaps shorter than `frames / bins` are closed, so
    /// there are at most `bins` spans. `bins == 0` gives none.
    pub(crate) fn presence(&self, spans: &[[u32; 2]], bins: u16) -> Vec<[u64; 2]> {
        if bins == 0 {
            return Vec::new();
        }
        let gap = u64::from(self.frames) / u64::from(bins);
        let mut marks: Vec<[u64; 2]> = Vec::new();
        for &[first, last] in spans {
            let (first, last) = (u64::from(first), u64::from(last));
            match marks.last_mut() {
                Some(mark) if first - mark[1] - 1 < gap => mark[1] = last,
                _ => marks.push([first, last]),
            }
        }
        marks
    }
}

/// Two edges of the same sample delimit its whole sticky interval. Different samples must touch.
fn interrupted(pair: &[(u32, u32)]) -> bool {
    pair[0].0 != pair[1].0 && pair[0].1 + 1 != pair[1].1
}
