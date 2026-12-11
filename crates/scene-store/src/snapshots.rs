//! Bounded per-entity cache of the latest [`Image`] seen on a track.
//!
//! Snapshots are sparse compared to per-frame detections: an entity's image may arrive once and stay relevant for the
//! rest of its track. Keeping the newest image per entity id inside a byte budget lets live and offline tracks answer
//! snapshot requests in O(1) without touching the hot-path Sample Item columns.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

use crate::history::History;
use foundation::{CancelToken, Cancelled};
use scene::{Image, Scene};

/// Default memory budget for one track's per-entity snapshot index.
pub(crate) const SNAPSHOT_CACHE_BYTES: usize = 16 << 20;

/// Cap on cached offline negative lookups so tracks with many entities stay bounded.
const MAX_CACHED_MISSES: usize = 4_096;

/// Bounded LRU-ish store of the newest [`Image`] per entity id.
pub(crate) struct EntitySnapshots {
    cap: usize,
    used: usize,
    rev: u64,
    order: VecDeque<String>,
    entries: HashMap<String, Image>,
}

impl EntitySnapshots {
    pub(crate) fn new(cap: usize) -> Self {
        Self {
            cap,
            used: 0,
            rev: 0,
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    /// Monotonic revision bumped whenever a newer image is stored.
    pub(crate) fn rev(&self) -> u64 {
        self.rev
    }

    /// Records every entity's newest image by timestamp from `scene`. Returns whether any stored image changed.
    pub(crate) fn record_scene(&mut self, scene: &Scene) -> bool {
        let mut changed = false;
        for entity in scene.entities() {
            if let Some(image) = newest_image(&entity.images)
                && self.insert(entity.id().as_str().to_owned(), image.clone())
            {
                changed = true;
            }
        }
        changed
    }

    /// Stores `image` for `entity` if it is newer than any stored image, evicting oldest entries to stay within `cap`.
    /// Returns whether the stored image changed.
    pub(crate) fn insert(&mut self, entity: String, image: Image) -> bool {
        let size = entry_bytes(&entity, &image);
        if size > self.cap {
            return false;
        }
        if self
            .entries
            .get(&entity)
            .is_some_and(|prev| prev.timestamp >= image.timestamp)
        {
            return false;
        }
        if let Some(prev) = self.entries.remove(&entity) {
            self.used = self.used.saturating_sub(entry_bytes(&entity, &prev));
            self.order.retain(|id| id != &entity);
        }
        while self.used + size > self.cap {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.used = self.used.saturating_sub(entry_bytes(&oldest, &removed));
            }
        }
        self.used += size;
        self.order.push_back(entity.clone());
        self.entries.insert(entity, image);
        self.rev = self.rev.wrapping_add(1);
        true
    }

    /// The newest stored image for `entity`, if any.
    pub(crate) fn get(&self, entity: &str) -> Option<Image> {
        self.entries.get(entity).cloned()
    }
}

fn newest_image(images: &[Image]) -> Option<&Image> {
    images.iter().max_by_key(|image| image.timestamp)
}

fn entry_bytes(entity: &str, image: &Image) -> usize {
    entity.len() + image.data.len() + size_of::<Image>()
}

struct OfflineSnapshots {
    hits: EntitySnapshots,
    misses: HashSet<String>,
}

/// Thread-safe lazy snapshot cache owned by an offline track.
pub(crate) struct SnapshotCache(Mutex<OfflineSnapshots>);

impl SnapshotCache {
    pub(crate) fn new() -> Self {
        Self(Mutex::new(OfflineSnapshots {
            hits: EntitySnapshots::new(SNAPSHOT_CACHE_BYTES),
            misses: HashSet::new(),
        }))
    }

    /// Resolves the newest stored image for `entity`, caching both hits and definitive misses; stops early without
    /// caching a miss if `cancel` is triggered.
    pub(crate) fn lookup<F>(
        &self,
        history: &History,
        entity: &str,
        cancel: &CancelToken,
        mut read_scene: F,
    ) -> Result<Option<Image>, Cancelled>
    where
        F: FnMut(usize) -> Option<Arc<Scene>>,
    {
        {
            let guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(hit) = guard.hits.get(entity) {
                return Ok(Some(hit));
            }
            if guard.misses.contains(entity) {
                return Ok(None);
            }
        }
        let Some(id) = history.find(entity) else {
            return Ok(None);
        };
        let mut best: Option<Image> = None;
        for &[first, last] in history.runs(id).iter().rev() {
            for sample in (first..=last).rev() {
                cancel.check()?;
                let Some(scene) = read_scene(sample as usize) else {
                    continue;
                };
                if let Some(image) = scene
                    .entities()
                    .iter()
                    .find(|item| item.id().as_str() == entity)
                    .and_then(|item| newest_image(&item.images))
                    && best
                        .as_ref()
                        .is_none_or(|cur| image.timestamp > cur.timestamp)
                {
                    best = Some(image.clone());
                }
            }
        }
        if let Some(image) = best {
            self.0
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .hits
                .insert(entity.to_owned(), image.clone());
            return Ok(Some(image));
        }
        let mut guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.misses.len() >= MAX_CACHED_MISSES {
            guard.misses.clear();
        }
        guard.misses.insert(entity.to_owned());
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use foundation::MediaTime;
    use scene::BoundingBox;

    use super::*;

    fn img(ts: i64, payload: &'static [u8]) -> Image {
        Image {
            timestamp: MediaTime(ts),
            bounding_box: BoundingBox::new(0.1, 0.2, 0.3, 0.4).expect("box"),
            data: payload.into(),
        }
    }

    #[test]
    fn evicts_oldest_when_over_budget_and_keeps_newest_timestamp() {
        let one = img(1, b"1234567890");
        let cap = entry_bytes("a", &one) * 2;
        let mut store = EntitySnapshots::new(cap);

        assert!(store.insert("a".into(), img(1, b"1234567890")));
        assert!(store.insert("b".into(), img(2, b"1234567890")));
        assert!(store.get("a").is_some() && store.get("b").is_some());

        assert!(store.insert("c".into(), img(3, b"1234567890")));
        assert!(store.get("a").is_none());
        assert_eq!(store.get("b").expect("b").timestamp, MediaTime(2));
        assert_eq!(store.get("c").expect("c").timestamp, MediaTime(3));

        // Newer timestamp replaces the stored image; equal or older timestamps are ignored.
        let rev_before_update = store.rev();
        assert!(store.insert("b".into(), img(4, b"1234567890")));
        let rev_after_update = store.rev();
        assert!(rev_after_update > rev_before_update);
        assert_eq!(store.get("b").expect("updated b").timestamp, MediaTime(4));

        assert!(!store.insert("b".into(), img(4, b"1234567890")));
        assert!(!store.insert("b".into(), img(3, b"1234567890")));
        assert_eq!(store.rev(), rev_after_update);
        assert_eq!(
            store.get("b").expect("kept newest b").timestamp,
            MediaTime(4)
        );
    }

    #[test]
    fn record_scene_selects_newest_image_by_timestamp_regardless_of_order() {
        let mut entity = scene::Entity::new(scene::EntityId::new("t1").expect("id"));
        entity.images = vec![img(20, b"newest"), img(10, b"older"), img(15, b"middle")];
        let scene = Scene::new(scene::TimeSlice::at(scene::SceneTime::Timestamp(
            MediaTime(100),
        )))
        .with_entities(vec![entity])
        .expect("scene");

        let mut store = EntitySnapshots::new(SNAPSHOT_CACHE_BYTES);
        assert!(store.record_scene(&scene));
        let stored = store.get("t1").expect("stored t1");
        assert_eq!(stored.timestamp, MediaTime(20));
        assert_eq!(stored.data.as_ref(), b"newest");
    }

    #[test]
    fn offline_lookup_selects_newest_image_timestamp_across_samples() {
        let mut earlier = scene::Entity::new(scene::EntityId::new("t1").expect("id"));
        earlier.images = vec![img(50, b"newer-crop")];
        let mut later = scene::Entity::new(scene::EntityId::new("t1").expect("id"));
        later.images = vec![img(30, b"older-crop")];

        let scenes = [
            Scene::new(scene::TimeSlice::at(scene::SceneTime::Timestamp(
                MediaTime(100),
            )))
            .with_entities(vec![earlier])
            .expect("scene 0"),
            Scene::new(scene::TimeSlice::at(scene::SceneTime::Timestamp(
                MediaTime(200),
            )))
            .with_entities(vec![later])
            .expect("scene 1"),
        ];
        let mut builder = crate::history::HistoryBuilder::new();
        for scene in &scenes {
            builder.add(scene);
        }
        let crate::history::Built::Ready(history) = builder
            .finish(None, &foundation::CancelToken::new())
            .expect("history");

        let cache = SnapshotCache::new();
        let found = cache
            .lookup(&history, "t1", &CancelToken::new(), |idx| {
                scenes.get(idx).cloned().map(Arc::new)
            })
            .expect("not cancelled")
            .expect("found t1");
        assert_eq!(found.timestamp, MediaTime(50));
        assert_eq!(found.data.as_ref(), b"newer-crop");
    }

    #[test]
    fn offline_lookup_stops_on_cancel_without_caching_a_miss() {
        let mut with_image = scene::Entity::new(scene::EntityId::new("t1").expect("id"));
        with_image.images = vec![img(50, b"crop")];
        let without_image = scene::Entity::new(scene::EntityId::new("t1").expect("id"));

        let scenes = [
            Scene::new(scene::TimeSlice::at(scene::SceneTime::Timestamp(
                MediaTime(100),
            )))
            .with_entities(vec![with_image])
            .expect("scene 0"),
            Scene::new(scene::TimeSlice::at(scene::SceneTime::Timestamp(
                MediaTime(200),
            )))
            .with_entities(vec![without_image])
            .expect("scene 1"),
        ];
        let mut builder = crate::history::HistoryBuilder::new();
        for scene in &scenes {
            builder.add(scene);
        }
        let crate::history::Built::Ready(history) =
            builder.finish(None, &CancelToken::new()).expect("history");

        let cache = SnapshotCache::new();
        let cancel = CancelToken::new();
        let mut reads = 0usize;
        let cancelled = cache.lookup(&history, "t1", &cancel, |idx| {
            reads += 1;
            cancel.cancel();
            scenes.get(idx).cloned().map(Arc::new)
        });
        assert!(cancelled.is_err());
        assert_eq!(reads, 1);

        let found = cache
            .lookup(&history, "t1", &CancelToken::new(), |idx| {
                scenes.get(idx).cloned().map(Arc::new)
            })
            .expect("uncancelled")
            .expect("not cached as miss");
        assert_eq!(found.data.as_ref(), b"crop");
    }
}
