//! The bounded caches a track keeps in memory: decoded Scenes and encoded Sample Items.

use std::{
    collections::{BTreeMap, HashMap},
    mem::{size_of, size_of_val},
    sync::{Arc, Mutex, OnceLock, PoisonError},
};

use foundation::UserError;
use scene::{EntityId, Fields, Operation, Scene, Value};

/// A generation's readers share each miss, but never hold the cache lock over a read or encode.
pub(crate) struct SharedCache<V>(Mutex<Shared<V>>);

struct Shared<V> {
    values: Lru<V>,
    loading: HashMap<usize, Arc<OnceLock<Result<V, UserError>>>>,
}

impl<V: Clone> SharedCache<V> {
    pub(crate) fn new(budget: usize) -> Self {
        Self(Mutex::new(Shared {
            values: Lru::new(budget),
            loading: HashMap::new(),
        }))
    }

    /// Returns the cached value for `index` without blocking or loading on a miss.
    pub(crate) fn get_cached(&self, index: usize) -> Option<V> {
        let mut cache = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        cache.values.get(index)
    }

    pub(crate) fn get_or_load(
        &self,
        index: usize,
        load: impl FnOnce() -> Result<(V, usize), UserError>,
    ) -> Result<V, UserError> {
        let pending = {
            let mut cache = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(value) = cache.values.get(index) {
                return Ok(value);
            }
            Arc::clone(cache.loading.entry(index).or_default())
        };
        pending
            .get_or_init(|| {
                let result = load();
                let mut cache = self.0.lock().unwrap_or_else(PoisonError::into_inner);
                cache.loading.remove(&index);
                result.map(|(value, bytes)| {
                    cache.values.insert(index, value.clone(), bytes);
                    value
                })
            })
            .clone()
    }

    #[cfg(test)]
    pub(crate) fn used(&self) -> usize {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values
            .used
    }
}

/// Least recently used values by sample index, kept under a byte budget.
pub(crate) struct Lru<V> {
    budget: usize,
    used: usize,
    tick: u64,
    entries: HashMap<usize, Entry<V>>,
    /// Entries by the tick they were last used, oldest first.
    recency: BTreeMap<u64, usize>,
}

/// Encoded Sample Items, measured by their length.
pub(crate) type ItemCache = Lru<Arc<[u8]>>;

struct Entry<V> {
    value: V,
    bytes: usize,
    tick: u64,
}

impl<V: Clone> Lru<V> {
    pub(crate) fn new(budget: usize) -> Self {
        Self {
            budget,
            used: 0,
            tick: 0,
            entries: HashMap::new(),
            recency: BTreeMap::new(),
        }
    }

    /// The value of sample `index`, marked as just used.
    pub(crate) fn get(&mut self, index: usize) -> Option<V> {
        self.tick += 1;
        let entry = self.entries.get_mut(&index)?;
        self.recency.remove(&entry.tick);
        entry.tick = self.tick;
        self.recency.insert(self.tick, index);
        Some(entry.value.clone())
    }

    /// Keeps `value` of `bytes`, evicting the least recently used until it fits. A value larger than the whole
    /// budget is not kept.
    pub(crate) fn insert(&mut self, index: usize, value: V, bytes: usize) {
        if bytes > self.budget || self.entries.contains_key(&index) {
            return;
        }
        while self.used + bytes > self.budget {
            let Some((_, oldest)) = self.recency.pop_first() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest) {
                self.used -= evicted.bytes;
            }
        }
        self.tick += 1;
        self.recency.insert(self.tick, index);
        self.entries.insert(
            index,
            Entry {
                value,
                bytes,
                tick: self.tick,
            },
        );
        self.used += bytes;
    }
}

/// An estimate of the memory a Scene holds: the sizes of its values plus the text and lists they own.
/// Each reference to a shared id counts its full allocation.
pub(crate) fn footprint(scene: &Scene) -> usize {
    let mut bytes = size_of::<Scene>() + fields(scene.debug()) + fields(scene.values());
    for entity in scene.entities() {
        bytes += size_of::<scene::Entity>() + id_bytes(entity.id());
        bytes += entity.end_reason.as_ref().map_or(0, |reason| reason.len());
        bytes += entity
            .images
            .iter()
            .map(|image| size_of::<scene::Image>() + image.data.len())
            .sum::<usize>();
        for observation in entity.observations() {
            bytes += size_of::<scene::Observation>()
                + fields(observation.source_data())
                + fields(observation.debug());
            if let Some(points) = observation.geometry.polygon_points() {
                bytes += size_of_val(points);
            }
            if observation.measurements.is_some() {
                bytes += size_of::<scene::Measurements>();
            }
            for class in &observation.classifications {
                bytes += size_of::<scene::Classification>()
                    + class.class_type.as_str().len()
                    + fields(&class.attributes);
            }
        }
    }
    bytes += size_of_val(scene.events());
    for event in scene.events() {
        bytes += event.involved_entity_ids().map(id_bytes).sum::<usize>();
        bytes += match &event.operation {
            Operation::Note { text } => text.len(),
            Operation::Merge { sources, .. } => size_of_val(sources.as_slice()),
            Operation::Split { targets, .. } => size_of_val(targets.as_slice()),
            Operation::Delete { .. } | Operation::Rename { .. } => 0,
        };
    }
    bytes += size_of_val(scene.relations());
    for relation in scene.relations() {
        bytes += relation.kind().len() + id_bytes(relation.source()) + id_bytes(relation.target());
    }
    bytes
}

fn id_bytes(id: &EntityId) -> usize {
    // Text plus the strong and weak reference counts of the Arc.
    id.as_str().len() + 2 * size_of::<usize>()
}

fn fields(fields: &Fields) -> usize {
    fields
        .iter()
        .map(|(key, value)| size_of::<(scene::Name, Value)>() + key.len() + payload(value))
        .sum()
}

fn payload(value: &Value) -> usize {
    match value {
        Value::Str(text) => text.len(),
        Value::List(items) => items
            .iter()
            .map(|item| size_of::<Value>() + payload(item))
            .sum(),
        Value::Map(entries) => fields(entries),
        Value::Null | Value::Bool(_) | Value::Int(_) | Value::Float(_) => 0,
    }
}
