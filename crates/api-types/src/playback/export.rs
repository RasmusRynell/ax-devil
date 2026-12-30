//! Wire types of an export job on the playback socket (`ClientMessage::Export`, `ServerMessage::Export`).

use crate::ErrorWire;
use ::export::LaneStyle;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Starts an export of the viewer's video with the lanes named, frozen as the viewer holds them; progress and the
/// result arrive as `Export` messages. Owners only; one export runs per backend.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
pub struct ExportRequestWire {
    /// Names the job in its `Export` messages.
    pub job: u32,
    /// The lanes to draw, in the order they tile.
    pub lanes: Vec<ExportLaneWire>,
    /// The first frame, a sequence id.
    #[ts(type = "number")]
    pub first: u64,
    /// The last frame, inclusive; equal to `first` for a PNG.
    #[ts(type = "number")]
    pub last: u64,
    /// What to write.
    pub format: ExportFormatWire,
    /// Where to write it on the backend's machine: an absolute path.
    pub path: String,
}

/// A catalog document as the backend served it to the viewer: the export draws with exactly that text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CatalogRefWire {
    /// The catalog id, such as `built-in:standard`.
    pub id: String,
    /// The revision of the document the viewer was served.
    pub revision: u32,
}

/// One lane an export draws.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
pub struct ExportLaneWire {
    /// The lane's position in `Opened.lanes`.
    pub lane: u16,
    /// The catalog the lane draws with.
    pub catalog: CatalogRefWire,
    /// How the lane looks.
    pub style: LaneStyle,
    /// The lane's policy revision; the backend refuses the export when it differs from its own.
    pub policy_revision: u32,
    /// The source revision the viewer holds, absent for a plain lane; the backend refuses the export when it differs.
    pub data_revision: Option<u32>,
}

/// H.264 export presets, from maximum quality to smallest file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ExportQualityWire {
    /// Maximum quality for the available H.264 encoder.
    Lossless,
    /// High quality.
    High,
    /// The default.
    Balanced,
    /// The smallest file.
    Small,
}

/// What an export writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "format")]
pub enum ExportFormatWire {
    /// An H.264 video in an MP4 file.
    Mp4 {
        /// The quality preset.
        quality: ExportQualityWire,
    },
    /// One still PNG; the range is a single frame.
    Png,
}

/// Where an export job stands.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "state")]
pub enum ExportStateWire {
    /// Frames are being written.
    Running {
        /// Frames written.
        #[ts(type = "number")]
        done: u64,
        /// Frames in the range.
        #[ts(type = "number")]
        total: u64,
    },
    /// The file is in place.
    Done,
    /// The job was cancelled and nothing was written.
    Cancelled,
    /// The job failed and nothing was written.
    Failed(ErrorWire),
}
