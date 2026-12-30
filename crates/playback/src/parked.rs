//! Frames that did not fit in the cache. A viewer can retain two, even when many viewers share one.

use crate::source::SessionState;
use crate::{SharedFrame, Want, rank};
use std::collections::BTreeMap;
use std::ops::RangeInclusive;

const SLOTS: usize = 2;

struct Waiting {
    frame: SharedFrame,
    readers: usize,
}

/// One copy per frame. Each occupied viewer slot holds its id and contributes one reader.
#[derive(Default)]
pub(crate) struct Parked(BTreeMap<u64, Waiting>);

impl Parked {
    pub(crate) fn ids(&self) -> impl Iterator<Item = u64> + '_ {
        self.0.keys().copied()
    }

    pub(crate) fn get(&self, id: u64) -> Option<SharedFrame> {
        self.0.get(&id).map(|waiting| waiting.frame.clone())
    }

    /// Reserves a slot for a newly decoded frame, unless the viewer has filled both.
    pub(crate) fn offer(&mut self, viewer: &mut SessionState, frame: &SharedFrame) -> bool {
        let id = frame.id().sequence_id;
        if viewer.parked.contains(&id) {
            return true;
        }
        if viewer.parked.len() == SLOTS {
            return false;
        }
        let waiting = self.0.entry(id).or_insert_with(|| Waiting {
            frame: frame.clone(),
            readers: 0,
        });
        waiting.readers += 1;
        viewer.parked.push(id);
        true
    }

    /// A late viewer takes its own reservations, so the first viewer can read, seek or leave.
    /// Keep the most urgent unsent frames within the viewer's new window.
    pub(crate) fn update(
        &mut self,
        viewer: &mut SessionState,
        want: Want,
        window: RangeInclusive<u64>,
    ) -> bool {
        if self.0.is_empty() {
            return false;
        }
        // Rank increases with distance on either side. Only the nearest candidates can win.
        let unsent = |(&id, _): (&u64, &Waiting)| (!viewer.sent.contains(id)).then_some(id);
        let before = self
            .0
            .range(*window.start()..want.playhead)
            .rev()
            .filter_map(unsent);
        let after = self
            .0
            .range(want.playhead..=*window.end())
            .filter_map(unsent);
        let mut next: Vec<_> = before.take(SLOTS).chain(after.take(SLOTS)).collect();
        next.sort_unstable_by_key(|&id| rank(want.direction, want.playhead, id));
        next.truncate(SLOTS);
        // Acquire before releasing: a frame in both windows keeps its last reference.
        for id in &next {
            if let Some(waiting) = self.0.get_mut(id) {
                waiting.readers += 1;
            }
        }
        self.release(std::mem::replace(&mut viewer.parked, next))
    }

    /// Returns whether any frame lost its last reader and may need planning again.
    pub(crate) fn release(&mut self, ids: Vec<u64>) -> bool {
        let mut removed = false;
        for id in ids {
            if let Some(waiting) = self.0.get_mut(&id) {
                waiting.readers -= 1;
                if waiting.readers == 0 {
                    self.0.remove(&id);
                    removed = true;
                }
            }
        }
        removed
    }
}
