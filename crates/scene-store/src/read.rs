//! What a viewer reads of a track, whether it is a decoded file or a live feed.

use std::sync::{Arc, Weak};

use foundation::{CancelToken, Cancelled, UserError, Warning};
use handler_api::Form;
use scene::MatchBasis;
use scene::{
    Coverage, Fields, FilterPolicy, Image, Scene, SceneTime, TimeSlice,
    serial::columns::encode_sample_item,
};

use crate::{History, HistoryUnavailable, Ingest, TrackSnapshot, track::Numbering};

/// A source of samples that can be read while it grows: a [`Track`](crate::Track) over an overlay file, or a
/// [`LiveTrack`](crate::LiveTrack) over a feed.
pub trait TrackRead: Send + Sync {
    /// The bases a lane may match the samples by.
    fn bases(&self) -> &[MatchBasis];

    /// The basis a lane starts with.
    fn default_basis(&self) -> MatchBasis;

    /// The options the source's decoder takes.
    fn options(&self) -> &Form;

    /// What is published now: the keys, which frames they decide and how far the ingest has got.
    fn snapshot(&self) -> Arc<TrackSnapshot>;

    /// Calls `listener` after every publication, on the thread that publishes, with no lock held. Only a weak
    /// reference is kept: dropping the listener's `Arc` removes it.
    fn on_change(&self, listener: Weak<dyn Fn() + Send + Sync>);

    /// The file history, once the ingest has ended: the objects the file holds, their classes, events and runs of
    /// samples. Shared while any caller holds it, so hold it across the pages of one query.
    fn history(&self) -> Result<Arc<History>, HistoryUnavailable>;

    /// What the source says about frames it has no Scene for.
    fn coverage(&self) -> Coverage;

    /// The class filters the source's content calls for.
    fn filter(&self) -> &FilterPolicy;

    /// What the source says about itself.
    fn metadata(&self) -> &Fields;

    /// The Scene of sample `index` of `snapshot`, a snapshot of this track: read by the numbering the snapshot holds,
    /// so a track that has numbered its samples anew since does not change which sample this is.
    fn scene_in(&self, snapshot: &TrackSnapshot, index: usize) -> Result<Arc<Scene>, UserError>;

    /// The encoded Sample Item of sample `index` of `snapshot`, a snapshot of this track, under the track's class
    /// filters and shared by every viewer of the track.
    fn item_in(&self, snapshot: &TrackSnapshot, index: usize) -> Result<Arc<[u8]>, UserError>;

    /// The encoded Sample Item of sample `index` if it is already resident in the in-memory item cache, without
    /// blocking on disk I/O or encoding. Returns `None` on a cache miss or if the track does not support fast lookup.
    fn cached_item_in(&self, _snapshot: &TrackSnapshot, _index: usize) -> Option<Arc<[u8]>> {
        None
    }

    /// The Sample Item of a Scene with no entities under the source's class filters: what stands in for a sample
    /// that cannot be read.
    fn empty_item(&self) -> Arc<[u8]> {
        let scene = Scene::new(TimeSlice::at(SceneTime::Frame(0)));
        encode_sample_item(&scene, self.filter())
            .unwrap_or_else(|error| {
                tracing::error!("cannot encode an empty Sample Item: {error}");
                Vec::new()
            })
            .into()
    }

    /// Problems the decoder and the store reported so far.
    fn warnings(&self) -> Arc<[Warning]> {
        self.snapshot().warnings.clone()
    }

    /// The Scene of sample `index` of the current snapshot; see [`scene_in`](Self::scene_in).
    fn scene(&self, index: usize) -> Result<Arc<Scene>, UserError> {
        self.scene_in(&self.snapshot(), index)
    }

    /// The encoded Sample Item of sample `index` of the current snapshot; see [`item_in`](Self::item_in).
    fn item(&self, index: usize) -> Result<Arc<[u8]>, UserError> {
        self.item_in(&self.snapshot(), index)
    }

    /// The already-measured mean encoded item size if this track's ingest has ended and measurement finished.
    fn cached_mean_item_bytes(&self) -> Option<u32> {
        let snapshot = self.snapshot();
        if snapshot.keys.is_empty() {
            return (snapshot.ingest != Ingest::Reading).then_some(0);
        }
        match &snapshot.numbering {
            Numbering::Artifact(generation) if snapshot.ingest != Ingest::Reading => {
                generation.mean_item_bytes.get().copied()
            }
            _ => None,
        }
    }

    /// Estimate the encoded size from evenly spaced samples, ignoring unreadable ones.
    /// Only a finished file with all probes successful can reuse its estimate across viewers.
    fn mean_item_bytes(&self, cancel: &CancelToken) -> u32 {
        const PROBES: usize = 8;
        let snapshot = self.snapshot();
        let count = snapshot.keys.len();
        if count == 0 {
            return 0;
        }
        let cached = match &snapshot.numbering {
            Numbering::Artifact(generation) if snapshot.ingest != Ingest::Reading => {
                Some(&generation.mean_item_bytes)
            }
            _ => None,
        };
        if let Some(&mean) = cached.and_then(std::sync::OnceLock::get) {
            return mean;
        }
        let probes = PROBES.min(count);
        let mut total = 0_u64;
        let mut read = 0_u64;
        for k in 0..probes {
            if cancel.is_cancelled() {
                break;
            }
            let index = k * (count - 1) / (probes - 1).max(1);
            if let Ok(item) = self.item_in(&snapshot, index) {
                total += item.len() as u64;
                read += 1;
            }
        }
        let mean = u32::try_from(total.checked_div(read).unwrap_or(0)).unwrap_or(u32::MAX);
        if read == probes as u64
            && let Some(cached) = cached
        {
            let _ = cached.set(mean);
        }
        mean
    }

    /// The newest stored picture for `entity` on this track, if any, stopping early if `cancel` is triggered.
    fn entity_snapshot(
        &self,
        _entity: &str,
        _cancel: &CancelToken,
    ) -> Result<Option<Image>, Cancelled> {
        Ok(None)
    }
}
