// Generated from api_types::playback::file_scope by make; do not edit.

import type { ErrorWire } from "./api_types.error";
import type { EventDetailWire, EventRowWire } from "./scene_store.events";
import type { FileRowWire, FileSortWire, SearchWire } from "./scene_store.query";

/**
 * Asks where one object of a lane's file is on the video: the answer is `File`. Independent of the lane's File scope
 * list, which it does not cancel; a newer `request` for the lane stops an older one still running, which is then not
 * answered. The lane's class toggles do not matter. Owners only.
 */
export type AppearancesWire = { 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * Names the request in its answer; the client drops answers of older requests.
 */
request: number, 
/**
 * The object's id.
 */
entity: string, };

/**
 * Which fields make two overlay rows equivalent.
 */
export type DifferenceOptionsWire = { 
/**
 * Match by object ID rather than spatial overlap.
 */
by_id: boolean, 
/**
 * Require the requested box overlap.
 */
boxes: boolean, 
/**
 * Minimum intersection over union in percent.
 */
minimum_overlap: number, 
/**
 * Compare class names.
 */
classification: boolean, 
/**
 * Compare confidence scores.
 */
confidence: boolean, 
/**
 * Largest allowed difference in confidence.
 */
tolerance: number, 
/**
 * Comma-separated classification attribute names.
 */
attributes: string, };

/**
 * A scan returns only changed ranges. Playback asks independently for nearby row masks.
 */
export type DifferencesWire = { 
/**
 * First lane in the open recording.
 */
lane: number, 
/**
 * Second lane.
 */
peer: number, 
/**
 * Identifies this page request.
 */
request: number, 
/**
 * First video frame to compare.
 */
start: number, 
/**
 * Request playback masks instead of scan ranges.
 */
masks: boolean, 
/**
 * Viewer-local comparison rules.
 */
options: DifferenceOptionsWire, };

/**
 * The answer to a File scope request (`FileQuery`, `Appearances`, `EventQuery` or `Event`): what the file holds, or
 * why it cannot be asked. The client matches it to its request by `ServerMessage::File`'s `lane` and `request`.
 */
export type FileAnswer = { "state": "Found", 
/**
 * The source revision the answer was made under; the client drops an answer of any other.
 */
data_revision: number, 
/**
 * The lane policy revision the answer was placed under; the client drops an answer of any other.
 */
policy_revision: number, 
/**
 * What was found; its kind is the request's.
 */
body: FileBody, } | { "state": "Unavailable", 
/**
 * Why the file cannot be asked.
 */
unavailable: FileScopeUnavailable, };

/**
 * What a found File scope answer holds, by the kind of request it answers.
 */
export type FileBody = { "kind": "Differences", 
/**
 * First video frame in the page.
 */
start: number, 
/**
 * First frame beyond this page.
 */
end: number, 
/**
 * Second lane's data revision.
 */
peer_data: number, 
/**
 * Second lane's policy revision.
 */
peer_policy: number, 
/**
 * Half-open ranges of changed frames, for a scan.
 */
runs: Array<[number, number]>, 
/**
 * Sample indices followed by unchanged-row flags in Sample Item order, for playback.
 */
masks: Array<[number, number, Array<number>, Array<number>]>, } | { "kind": "Objects", 
/**
 * How many objects the video shows that the class toggles keep.
 */
total: number, 
/**
 * How many of them the search matches, which is how many rows there are.
 */
matched: number, 
/**
 * The request's `offset`.
 */
offset: number, 
/**
 * Rows `offset` to `offset + rows.len()` of the list.
 */
rows: Array<FileRowWire>, 
/**
 * Where the request's `locate` object is in the list; `None` when the request named none.
 */
located: Located | null, } | { "kind": "Appearances", 
/**
 * The object's id from the request.
 */
entity: string, 
/**
 * The frames the video shows the object on, as `[first, last]` spans of consecutive frames, ascending, with a
 * frame between two. Empty when the file has no such object or no frame shows it.
 */
spans: Array<[number, number]>, 
/**
 * Whether the object has more spans than are sent: these are its first ones.
 */
truncated: boolean, 
/**
 * The events that involve the object, in frame order.
 */
events: Array<EventRowWire>, 
/**
 * Whether the object has more events than are sent: these are its first ones.
 */
events_truncated: boolean, } | { "kind": "Events", 
/**
 * How many events the video shows.
 */
total: number, 
/**
 * How many of them the search matches, which is how many rows there are.
 */
matched: number, 
/**
 * The request's `offset`.
 */
offset: number, 
/**
 * Rows `offset` to `offset + rows.len()` of the list, in frame order.
 */
rows: Array<EventRowWire>, 
/**
 * The row of the request's `locate` event; `None` when the request named none or the list does not hold it.
 */
located: number | null, 
/**
 * How many rows are on frames at or before the request's `frame`, which is where the line for that frame
 * goes; `None` when the request named none.
 */
frame_row: number | null, } | { "kind": "Event", 
/**
 * The event from the request.
 */
event: number, 
/**
 * The event; `None` when the file has no such event or the video does not show it.
 */
detail: EventDetailWire | null, };

/**
 * Asks for rows of a lane's File scope list: the objects its whole file holds that the video shows under the lane's
 * matching, kept by the class toggles and the search, sorted and paged. The answer is `File`. One request runs per
 * lane; a newer `request` replaces the older, which is never answered. Owners only. A `limit` outside 1 to 200 or
 * `bins` above 256 is a `LaneProblem`.
 */
export type FileQueryWire = { 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * Names the request in its answer; the client drops answers of older requests.
 */
request: number, 
/**
 * The search, parsed by the client.
 */
query: SearchWire, 
/**
 * The lane's class toggles: bit `i % 32` of word `i / 32` is set for each enabled filter option, as in the
 * Sample Item's class mask.
 */
classes: Array<number>, 
/**
 * The order of the rows.
 */
sort: FileSortWire, 
/**
 * The first row to send.
 */
offset: number, 
/**
 * How many rows to send at most, from 1 to 200.
 */
limit: number, 
/**
 * The most spans of presence per row, from 0 to 256; 0 sends none.
 */
bins: number, 
/**
 * An object whose row in the list is wanted whatever the page: the answer's `located`.
 */
locate: string | null, };

/**
 * Why a File scope query has no rows.
 */
export type FileScopeUnavailable = { "state": "Reading" } | { "state": "Following" } | { "state": "TooLarge" } | { "state": "Failed" } & ErrorWire | { "state": "PlainLane" };

/**
 * Where an object is in a File scope list, the answer to `ClientMessage::FileQuery`'s `locate`.
 */
export type Located = { 
/**
 * The object's id from the request.
 */
id: string, 
/**
 * The index of its row in the whole list, whichever page was asked; `None` when the list does not hold it.
 */
row: number | null, };
