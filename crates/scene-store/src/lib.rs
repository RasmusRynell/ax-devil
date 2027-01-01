//! Overlay data on disk and in memory: decode an overlay file once, keep every Scene in a private artifact, and hand
//! out Scenes by sample index from a bounded cache.
//!
//! [`TrackRegistry::open`] gives the [`Track`] of one overlay file and shares it while
//! anyone holds it. A track can be read while its file is still being decoded; [`TrackRead::snapshot`] says how much is
//! final. The artifact format, the ingest rules and the memory bound are in the crate README.

mod derive;
mod events;
mod format;
mod group;
mod history;
mod ingest;
mod input;
mod io;
mod keylog;
mod lanefile;
mod link;
mod live;
mod load;
mod lru;
mod output;
mod placement;
mod query;
mod read;
mod registry;
mod settle;
mod settled;
mod snapshots;
mod sort;
mod source;
mod stat;
mod summary;
mod track;
mod warnings;
mod writer;

#[cfg(test)]
mod tests;

pub use derive::{DERIVED_FOLDER, LANE_FOLDER, build_bundle, is_bundle_file, is_lane_file};
pub use events::{
    EventAnchor, EventDetail, EventMatches, EventObject, EventPlacement, EventQuery, EventRow,
    EventView, Involved,
};
pub use format::STORE_FORMAT_VERSION;
pub use history::{EventRef, History, HistoryUnavailable};
pub use lanefile::write_lane;
pub use live::{Feed, LiveTrack};
pub use placement::Placement;
pub use query::{Matches, Op, Query, Row, Search, Sort, SortKey, Term, appearances};
pub use read::TrackRead;
pub use registry::{
    Admission, SCENE_CACHE_BYTES, SCENE_FOLDER, TrackKey, TrackRegistry, is_scene_file,
};
pub use track::{Decided, Ingest, Track, TrackSnapshot};

/// A stored artifact, lane or bundle is named by a full lowercase SHA-256 digest.
fn is_digest_file(name: &str, extension: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        ext == extension
            && stem.len() == 64
            && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}
