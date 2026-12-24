//! Wire types of File scope requests on the playback socket: the objects and events a lane's whole overlay file holds,
//! as the lane shows them. Each request for objects, appearances, events or differences gets
//! one `ServerMessage::File` holding a [`FileAnswer`], which the client matches to its request by lane and
//! request id. The query, rows and event types are `scene_store`'s own.

use crate::ErrorWire;
use scene_store::{EventDetail, EventRow, Row, Search, Sort};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Which fields make two overlay rows equivalent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
pub struct DifferenceOptionsWire {
    /// Match by object ID rather than spatial overlap.
    pub by_id: bool,
    /// Require the requested box overlap.
    pub boxes: bool,
    /// Minimum intersection over union in percent.
    pub minimum_overlap: u8,
    /// Compare class names.
    pub classification: bool,
    /// Compare confidence scores.
    pub confidence: bool,
    /// Largest allowed difference in confidence.
    pub tolerance: f64,
    /// Comma-separated classification attribute names.
    pub attributes: String,
}

/// A scan returns only changed ranges. Playback asks independently for nearby row masks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
pub struct DifferencesWire {
    /// First lane in the open recording.
    pub lane: u16,
    /// Second lane.
    pub peer: u16,
    /// Identifies this page request.
    pub request: u32,
    /// First video frame to compare.
    #[ts(type = "number")]
    pub start: u64,
    /// Request playback masks instead of scan ranges.
    pub masks: bool,
    /// Viewer-local comparison rules.
    pub options: DifferenceOptionsWire,
}

/// Asks for rows of a lane's File scope list: the objects its whole file holds that the video shows under the lane's
/// matching, kept by the class toggles and the search, sorted and paged. The answer is `File`. One request runs per
/// lane; a newer `request` replaces the older, which is never answered. Owners only. A `limit` outside 1 to 200 or
/// `bins` above 256 is a `LaneProblem`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
pub struct FileQueryWire {
    /// The lane's position in `Opened.lanes`.
    pub lane: u16,
    /// Names the request in its answer; the client drops answers of older requests.
    pub request: u32,
    /// The search, parsed by the client.
    pub query: Search,
    /// The lane's class toggles: bit `i % 32` of word `i / 32` is set for each enabled filter option, as in the
    /// Sample Item's class mask.
    pub classes: Vec<u32>,
    /// The order of the rows.
    pub sort: Sort,
    /// The first row to send.
    pub offset: u32,
    /// How many rows to send at most, from 1 to 200.
    pub limit: u32,
    /// The most spans of presence per row, from 0 to 256; 0 sends none.
    pub bins: u16,
    /// An object whose row in the list is wanted whatever the page: the answer's `located`.
    pub locate: Option<String>,
}

/// Asks where one object of a lane's file is on the video: the answer is `File`. Independent of the lane's File scope
/// list, which it does not cancel; a newer `request` for the lane stops an older one still running, which is then not
/// answered. The lane's class toggles do not matter. Owners only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AppearancesWire {
    /// The lane's position in `Opened.lanes`.
    pub lane: u16,
    /// Names the request in its answer; the client drops answers of older requests.
    pub request: u32,
    /// The object's id.
    pub entity: String,
}

/// Why a File scope query has no rows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "state")]
pub enum FileScopeUnavailable {
    /// The file is not loaded or still being read; ask again when the lane's status says it is complete or incomplete.
    Reading,
    /// The viewer follows a presenter, who alone sees the file beyond the frames shown.
    Following,
    /// The file has more objects than a list can hold.
    TooLarge,
    /// The file's objects could not be listed, and why.
    Failed(ErrorWire),
    /// The lane draws no overlay file.
    PlainLane,
}

/// Where an object is in a File scope list, the answer to `ClientMessage::FileQuery`'s `locate`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Located {
    /// The object's id from the request.
    pub id: String,
    /// The index of its row in the whole list, whichever page was asked; `None` when the list does not hold it.
    pub row: Option<u32>,
}

/// The answer to a File scope request (`FileQuery`, `Appearances`, `EventQuery` or `Event`): what the file holds, or
/// why it cannot be asked. The client matches it to its request by `ServerMessage::File`'s `lane` and `request`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "state")]
pub enum FileAnswer {
    /// The request was answered.
    Found {
        /// The source revision the answer was made under; the client drops an answer of any other.
        data_revision: u32,
        /// The lane policy revision the answer was placed under; the client drops an answer of any other.
        policy_revision: u32,
        /// What was found; its kind is the request's.
        body: FileBody,
    },
    /// There is no answer, and why.
    Unavailable {
        /// Why the file cannot be asked.
        unavailable: FileScopeUnavailable,
    },
}

/// What a found File scope answer holds, by the kind of request it answers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind")]
pub enum FileBody {
    /// Comparison of the same video frames under both lanes' timing policies.
    Differences {
        /// First video frame in the page.
        #[ts(type = "number")]
        start: u64,
        /// First frame beyond this page.
        #[ts(type = "number")]
        end: u64,
        /// Second lane's data revision.
        peer_data: u32,
        /// Second lane's policy revision.
        peer_policy: u32,
        /// Half-open ranges of changed frames, for a scan.
        #[ts(type = "Array<[number, number]>")]
        runs: Vec<(u64, u64)>,
        /// Sample indices followed by unchanged-row flags in Sample Item order, for playback.
        masks: Vec<(u32, u32, Vec<u8>, Vec<u8>)>,
    },
    /// Rows of the objects list, the answer to `FileQuery`.
    Objects {
        /// How many objects the video shows that the class toggles keep.
        #[ts(type = "number")]
        total: u64,
        /// How many of them the search matches, which is how many rows there are.
        #[ts(type = "number")]
        matched: u64,
        /// The request's `offset`.
        offset: u32,
        /// Rows `offset` to `offset + rows.len()` of the list.
        rows: Vec<Row>,
        /// Where the request's `locate` object is in the list; `None` when the request named none.
        located: Option<Located>,
    },
    /// Where one object is on the video, the answer to `Appearances`.
    Appearances {
        /// The object's id from the request.
        entity: String,
        /// The frames the video shows the object on, as `[first, last]` spans of consecutive frames, ascending, with a
        /// frame between two. Empty when the file has no such object or no frame shows it.
        #[ts(type = "Array<[number, number]>")]
        spans: Vec<[u64; 2]>,
        /// Whether the object has more spans than are sent: these are its first ones.
        truncated: bool,
        /// The events that involve the object, in frame order.
        events: Vec<EventRow>,
        /// Whether the object has more events than are sent: these are its first ones.
        events_truncated: bool,
    },
    /// Rows of the event list, the answer to `EventQuery`.
    Events {
        /// How many events the video shows.
        #[ts(type = "number")]
        total: u64,
        /// How many of them the search matches, which is how many rows there are.
        #[ts(type = "number")]
        matched: u64,
        /// The request's `offset`.
        offset: u32,
        /// Rows `offset` to `offset + rows.len()` of the list, in frame order.
        rows: Vec<EventRow>,
        /// The row of the request's `locate` event; `None` when the request named none or the list does not hold it.
        located: Option<u32>,
        /// How many rows are on frames at or before the request's `frame`, which is where the line for that frame
        /// goes; `None` when the request named none.
        frame_row: Option<u32>,
    },
    /// One event, the answer to `Event`.
    Event {
        /// The event from the request.
        event: u32,
        /// The event; `None` when the file has no such event or the video does not show it.
        detail: Option<EventDetail>,
    },
}
