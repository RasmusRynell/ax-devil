//! One-to-one comparison of the observations visible in two Sample Items.

use crate::serial::columns::{attributes::selected, rows};
use crate::{Classification, Scene};

/// Which differences keep a pair of observations visible.
#[derive(Clone, Debug)]
pub struct Options {
    /// Pair by entity ID instead of requiring at least 50% intersection over union.
    pub by_id: bool,
    /// Require the chosen overlap in addition to the pairing rule.
    pub boxes: bool,
    /// Minimum intersection over union in percent.
    pub minimum_overlap: u8,
    /// Compare primary class names.
    pub classification: bool,
    /// Compare primary class confidences, including their presence.
    pub confidence: bool,
    /// Largest allowed absolute confidence difference.
    pub tolerance: f64,
    /// Comma-separated primary classification attributes to compare.
    pub attributes: String,
}

#[derive(Clone, Copy, PartialEq)]
struct Bounds {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl Bounds {
    fn area(self) -> f64 {
        (self.right - self.left) * (self.bottom - self.top)
    }

    fn overlap(self, other: Self) -> f64 {
        if self == other {
            return 1.0;
        }
        let w = self.right.min(other.right) - self.left.max(other.left);
        let h = self.bottom.min(other.bottom) - self.top.max(other.top);
        if w <= 0.0 || h <= 0.0 {
            return 0.0;
        }
        w * h / (self.area() + other.area() - w * h)
    }
}

struct Row<'a> {
    bounds: Bounds,
    id: &'a str,
    primary: Option<&'a Classification>,
}

fn sample(scene: &Scene) -> Vec<Row<'_>> {
    let mut sample = Vec::with_capacity(scene.entities().len());
    for row in rows(scene) {
        let b = row.observation.geometry.bounds();
        // The Sample Item rounds its coordinates to f32 before the viewer sees them.
        let edge = |x: f64| f64::from(x as f32);
        sample.push(Row {
            bounds: Bounds {
                left: edge(b.left()),
                top: edge(b.top()),
                right: edge(b.right()),
                bottom: edge(b.bottom()),
            },
            id: row.entity.id().as_str(),
            primary: row.primary,
        });
    }
    sample
}

struct Rules {
    options: Options,
    names: Vec<String>,
}

impl Rules {
    fn same(&self, a: &Row<'_>, b: &Row<'_>) -> bool {
        let (x, y) = (a.primary, b.primary);
        if self.options.classification && x.map(|c| &c.class_type) != y.map(|c| &c.class_type) {
            return false;
        }
        if self.options.confidence {
            match (x.and_then(|c| c.confidence), y.and_then(|c| c.confidence)) {
                (None, None) => {}
                (Some(x), Some(y))
                    if (x.value() - y.value()).abs() <= self.options.tolerance + f64::EPSILON => {}
                _ => return false,
            }
        }
        self.names
            .iter()
            .all(|name| selected(x, name) == selected(y, name))
    }
}

// A run of identical boxes in candidate order. Claims are permanent (only the
// owner changes), so no later free search needs to revisit the claimed prefix.
struct Run {
    start: usize,
    first_free: usize,
    end: usize,
}

#[derive(Default)]
struct Index {
    order: Vec<usize>,
    runs: Vec<Run>,
}

impl Index {
    fn build(&mut self, b: &[Row<'_>], by_id: bool) {
        self.order.clear();
        self.order.extend(0..b.len());
        if by_id {
            self.order.sort_unstable_by_key(|&j| (b[j].id, j));
        } else {
            self.order.sort_unstable_by(|&i, &j| {
                b[i].bounds
                    .left
                    .partial_cmp(&b[j].bounds.left)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(i.cmp(&j))
            });
        }
        self.runs.clear();
        let mut start = 0;
        for group in self
            .order
            .chunk_by(|&i, &j| b[i].bounds == b[j].bounds && (!by_id || b[i].id == b[j].id))
        {
            let end = start + group.len();
            self.runs.push(Run {
                start,
                first_free: start,
                end,
            });
            start = end;
        }
    }

    fn candidates(
        &mut self,
        row: &Row<'_>,
        b: &[Row<'_>],
        options: &Options,
    ) -> impl Iterator<Item = (&[usize], &mut Run, f64)> {
        let order = self.order.as_slice();
        let first = move |run: &Run| &b[order[run.start]];
        let exact = options.boxes && options.minimum_overlap == 100;
        let start = if options.by_id {
            self.runs.partition_point(|r| first(r).id < row.id)
        } else {
            let x = row.bounds.left;
            // At 50% IoU the other box cannot extend left by more than our width.
            let lower = if exact { x } else { x - (row.bounds.right - x) };
            self.runs.partition_point(|r| first(r).bounds.left < lower)
        };
        let upper = if exact {
            row.bounds.left
        } else {
            row.bounds.right
        };
        self.runs[start..]
            .iter_mut()
            .take_while(move |run| {
                if options.by_id {
                    first(run).id == row.id
                } else {
                    first(run).bounds.left <= upper
                }
            })
            .filter_map(move |run| {
                let iou = row.bounds.overlap(first(run).bounds);
                ((options.by_id || iou >= 0.5)
                    && (!options.boxes || iou * 100.0 >= f64::from(options.minimum_overlap)))
                .then_some((order, run, iou))
            })
    }
}

const NONE: usize = usize::MAX;
const BLOCKED: usize = usize::MAX - 1;

#[derive(Default)]
struct Search {
    owner: Vec<usize>,
    mate: Vec<usize>,
    seen: Vec<usize>,
    via: Vec<usize>,
    queue: Vec<usize>,
}

impl Search {
    fn reset(&mut self, left: usize, right: usize) {
        self.owner.clear();
        self.owner.resize(right, NONE);
        self.mate.clear();
        self.mate.resize(left, NONE);
        self.seen.clear();
        self.seen.resize(right, NONE);
        self.via.resize(right, NONE);
    }

    // Search alternating paths breadth-first, generating edges only when needed.
    // First try just the free rows, so even a dense crowd needs no queue expansion.
    fn augment(
        &mut self,
        root: usize,
        a: &[Row<'_>],
        b: &[Row<'_>],
        index: &mut Index,
        rules: &Rules,
    ) -> Option<usize> {
        self.queue.clear();
        self.queue.push(root);
        let options = &rules.options;
        let mut head = 0;
        while head < self.queue.len() {
            let i = self.queue[head];
            let row = &a[i];
            let mut best = -1.0;
            let mut free = NONE;
            for (order, run, iou) in index.candidates(row, b, options) {
                while run.first_free < run.end && self.owner[order[run.first_free]] != NONE {
                    run.first_free += 1;
                }
                if iou > best
                    && let Some(&j) = order[run.first_free..run.end]
                        .iter()
                        .find(|&&j| self.owner[j] == NONE && rules.same(row, &b[j]))
                {
                    self.via[j] = i;
                    best = iou;
                    free = j;
                    if best == 1.0 {
                        break;
                    }
                }
            }
            if free != NONE {
                let mut j = free;
                while j != NONE {
                    let i = self.via[j];
                    self.owner[j] = i;
                    j = std::mem::replace(&mut self.mate[i], j);
                }
                return Some(free);
            }
            for (order, run, _) in index.candidates(row, b, options) {
                for &j in &order[run.start..run.end] {
                    if self.owner[j] != NONE
                        && self.seen[j] != root
                        && self.seen[j] != BLOCKED
                        && rules.same(row, &b[j])
                    {
                        self.seen[j] = root;
                        self.via[j] = i;
                        self.queue.push(self.owner[j]);
                    }
                }
            }
            head += 1;
        }
        // This entire component leads only to occupied rows. Adding more left
        // rows cannot free one, so later searches need not expand it again.
        for &i in &self.queue[1..] {
            self.seen[self.mate[i]] = BLOCKED;
        }
        None
    }
}

/// Reuses the candidate index, alternating-path search storage and masks across samples.
pub struct Matcher {
    rules: Rules,
    index: Index,
    search: Search,
    left: Vec<u8>,
    right: Vec<u8>,
}

impl Matcher {
    /// Prepare one set of comparison rules for a sequence of samples.
    pub fn new(options: Options) -> Self {
        let names = options
            .attributes
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .collect();
        Self {
            rules: Rules { options, names },
            index: Index::default(),
            search: Search::default(),
            left: Vec::new(),
            right: Vec::new(),
        }
    }

    /// Whether either sample has an unmatched row. Stop at the first failed
    /// augmentation: a larger prefix cannot repair a deficit in a smaller one.
    pub fn differs(&mut self, left: &Scene, right: &Scene) -> bool {
        let a = sample(left);
        let b = sample(right);
        if a.len() != b.len() {
            return true;
        }
        self.index.build(&b, self.rules.options.by_id);
        self.search.reset(a.len(), b.len());
        (0..a.len()).any(|root| {
            self.search
                .augment(root, &a, &b, &mut self.index, &self.rules)
                .is_none()
        })
    }

    /// One mask per Scene in Sample Item row order. A `1` hides an unchanged observation.
    pub fn compare(&mut self, left: &Scene, right: &Scene) -> (&[u8], &[u8]) {
        let a = sample(left);
        let b = sample(right);
        self.left.clear();
        self.left.resize(a.len(), 0);
        self.right.clear();
        self.right.resize(b.len(), 0);
        self.index.build(&b, self.rules.options.by_id);
        self.search.reset(a.len(), b.len());
        let mut remaining = b.len();
        for root in 0..a.len() {
            if remaining == 0 {
                break;
            }
            if let Some(j) = self
                .search
                .augment(root, &a, &b, &mut self.index, &self.rules)
            {
                self.left[root] = 1;
                self.right[j] = 1;
                remaining -= 1;
            }
        }
        (&self.left, &self.right)
    }
}

#[cfg(test)]
mod tests;
