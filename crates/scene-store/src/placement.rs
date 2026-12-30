//! Placing a file's samples on one video's frames: which frame shows which sample under the lane's matching, so a run of
//! samples becomes the frames it is on screen.

use foundation::{CancelToken, Cancelled, Timeline};
use scene::Coverage;
use scene::matching::{MatchPolicy, SampleKeys, SelectCursor, Selection};

/// How many frames between two checks of the cancel token.
const CANCEL_EVERY: u32 = 4096;

/// What every frame of a video shows of one overlay file, as the Overlay Lookup selects it. Eight bytes per frame.
///
/// Frames are `u32`: a video past `u32::MAX` frames is placed up to that frame.
pub struct Placement {
    frames: u32,
    /// (Sample, frame) pairs in sample order, then frame order within a sample.
    by_sample: Vec<(u32, u32)>,
    /// When both orders agree, only blank frames can interrupt a sample run. With shuffled
    /// samples any other sample can intervene, so those queries use the exact frame ids instead.
    blank_frames: Option<Vec<u32>>,
}

impl Placement {
    /// About how much memory the placement holds, in bytes.
    pub fn bytes(&self) -> usize {
        size_of_val(self.by_sample.as_slice()) + self.blank_frames.as_deref().map_or(0, size_of_val)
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
        let mut by_sample = Vec::new();
        let mut blanks = Vec::new();
        for frame in 0..frames {
            if frame % CANCEL_EVERY == 0 {
                cancel.check()?;
            }
            let Some(id) = timeline.frame(u64::from(frame)) else {
                break;
            };
            match cursor.select(keys, coverage, id, timeline, policy) {
                Selection::Sample { index, .. } => {
                    by_sample.push((index as u32, frame));
                }
                Selection::None | Selection::Empty => blanks.push(frame),
            }
        }
        let blank_frames = if by_sample.is_sorted() {
            Some(blanks)
        } else {
            by_sample.sort_unstable();
            cancel.check()?;
            None
        };
        Ok(Self {
            frames,
            by_sample,
            blank_frames,
        })
    }

    /// The frames showing the samples of `runs` (first and last sample of each), as spans of consecutive frames
    /// `[first, last]`. Spans that touch are one, even across runs.
    pub(crate) fn spans(&self, runs: &[[u32; 2]]) -> Vec<[u32; 2]> {
        let mut spans = Vec::new();
        let Some(blanks) = &self.blank_frames else {
            let mut frames: Vec<_> = self.matching_frames(runs).collect();
            frames.sort_unstable();
            for frame in frames {
                push_span(&mut spans, [frame, frame]);
            }
            return spans;
        };
        for &run in runs {
            let frames = self.frames_of(run);
            let (Some(&(_, first)), Some(&(_, last))) = (frames.first(), frames.last()) else {
                continue;
            };
            let from = blanks.partition_point(|&blank| blank <= first);
            let to = blanks.partition_point(|&blank| blank < last);
            let mut start = first;
            for &blank in &blanks[from..to] {
                if blank > start {
                    push_span(&mut spans, [start, blank - 1]);
                }
                start = blank + 1;
            }
            push_span(&mut spans, [start, last]);
        }
        spans
    }

    /// The first and last frame showing any sample of `runs`, or `None` when no frame shows one.
    pub(crate) fn bounds(&self, runs: &[[u32; 2]]) -> Option<(u32, u32)> {
        let mut frames = self.matching_frames(runs);
        let first = frames.next()?;
        if self.blank_frames.is_some() {
            return Some((first, frames.next_back().unwrap_or(first)));
        }
        Some(frames.fold((first, first), |(lo, hi), frame| {
            (lo.min(frame), hi.max(frame))
        }))
    }

    fn matching_frames(&self, runs: &[[u32; 2]]) -> impl DoubleEndedIterator<Item = u32> {
        runs.iter()
            .flat_map(|&run| self.frames_of(run))
            .map(|&(_, frame)| frame)
    }

    fn frames_of(&self, [first, last]: [u32; 2]) -> &[(u32, u32)] {
        let start = self
            .by_sample
            .partition_point(|&(sample, _)| sample < first);
        let stop = self
            .by_sample
            .partition_point(|&(sample, _)| sample <= last);
        &self.by_sample[start..stop]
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

/// Adds `span` after `spans`, joined to the last one when they touch.
fn push_span(spans: &mut Vec<[u32; 2]>, span: [u32; 2]) {
    match spans.last_mut() {
        Some(last) if last[1] + 1 == span[0] => last[1] = span[1],
        _ => spans.push(span),
    }
}
