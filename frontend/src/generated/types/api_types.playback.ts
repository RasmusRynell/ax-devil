// Generated from api_types::playback by make; do not edit.

import type { CatalogInfoWire } from "./api_types.catalogs";
import type { ErrorParams, ErrorWire } from "./api_types.error";
import type { InspectionRead, InspectionReadResult, InspectionRelease, InspectionWire, ObjectItemsWire } from "./api_types.inspect";
import type { LiveAction, LiveEventsWire, LiveGapWire, LiveOpenedWire, LiveStatusWire } from "./api_types.live";
import type { EventAskWire, EventQueryWire, FindEventWire } from "./api_types.playback.events";
import type { CatalogRefWire, ExportRequestWire, ExportStateWire } from "./api_types.playback.export";
import type { AppearancesWire, DifferencesWire, FileAnswer, FileQueryWire } from "./api_types.playback.file_scope";
import type { LaneDefaultsWire, LaneInfo, LanePolicyWire, LaneStatusWire } from "./api_types.playback.lane";
import type { CadenceWire, VideoPtsWire, Want } from "./api_types.playback.want";
import type { ErrorCode } from "./foundation.error";

/**
 * What the frontend sends.
 */
export type ClientMessage = { "type": "Open", 
/**
 * The ticket.
 */
ticket: string, 
/**
 * The frame to show, paused; the first frame when absent.
 */
start_frame?: number, 
/**
 * The most bytes of Sample Items the viewer holds at once, fixed for the stream. The backend never has more
 * than this sent, except one item larger than it alone.
 */
data_bytes: number, 
/**
 * Codec families the viewer can decode client-side via WebCodecs (e.g. `["h264", "hevc"]`); empty or absent
 * when the viewer wants decoded frames (local planes or remote JPEG).
 */
webcodecs?: Array<string>, } | { "type": "Want" } & Want | { "type": "FallbackToJpeg" } | { "type": "LanePolicy", 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * Counts the lane's changes; Frame Maps carry the revision they were selected under.
 */
revision: number, 
/**
 * How samples are selected.
 */
policy: LanePolicyWire, 
/**
 * Whether the lane is shown; an unsubscribed lane gets no Frame Maps and its samples are not sent for it.
 */
subscribed: boolean, } | { "type": "Prepare", 
/**
 * The entry's id, `EntryInfo::id`.
 */
entry: string | null, 
/**
 * The labels of the lanes to prepare, `EntryInfo::lanes`.
 */
lanes: Array<string>, } | { "type": "Catalog", 
/**
 * The catalog id, such as `built-in:standard`.
 */
id: string, 
/**
 * When a slot is needed, prefer this id for export eviction or subscription replacement.
 */
replace?: string, } | { "type": "Inspect", 
/**
 * Client request generation, echoed unchanged in the reply.
 */
request: number, 
/**
 * The viewer's source id, `LaneInfo::source`.
 */
source: number, 
/**
 * The source revision the sample belongs to.
 */
data_revision: number, 
/**
 * The sample's index in its source.
 */
sample: number, 
/**
 * The object's id; at most 1024 bytes.
 */
entity: string, } | { "type": "InspectContinue" } & InspectionRead | { "type": "InspectRelease" } & InspectionRelease | { "type": "InspectFields", 
/**
 * Client request generation, echoed unchanged in the reply.
 */
request: number, 
/**
 * The viewer's source id, `LaneInfo::source`.
 */
source: number, 
/**
 * The source revision the sample belongs to.
 */
data_revision: number, 
/**
 * The sample's index in its source.
 */
sample: number, 
/**
 * The paths a search names, in its spelling; at most 64, each at most 1024 bytes.
 */
paths: Array<string>, } | { "type": "Export" } & ExportRequestWire | { "type": "CancelExport", 
/**
 * The job to cancel.
 */
job: number, } | { "type": "FileQuery" } & FileQueryWire | { "type": "Differences" } & DifferencesWire | { "type": "FileRelease", 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, } | { "type": "Live", 
/**
 * What to do.
 */
action: LiveAction, } | { "type": "Appearances" } & AppearancesWire | { "type": "EventQuery" } & EventQueryWire | { "type": "Event" } & EventAskWire | { "type": "FindEvent" } & FindEventWire | { "type": "EventRelease", 
/**
 * The lane position.
 */
lane: number, } | { "type": "Close" };

/**
 * WebCodecs decoder configuration sent in `ServerMessage::Opened` when frames travel as compressed
 * `KIND_ENCODED_PACKET` envelopes.
 */
export type EncodedVideoWire = { 
/**
 * RFC 6381 / WebCodecs codec string (for example `"avc1.64002a"`).
 */
codec: string, 
/**
 * Base64-encoded codec configuration record (`avcC` / `hvcC`), omitted when not needed.
 */
description_b64?: string, 
/**
 * Coded picture width in pixels.
 */
coded_width: number, 
/**
 * Coded picture height in pixels.
 */
coded_height: number, 
/**
 * Maximum B-frame reorder depth reported by the stream.
 */
has_b_frames: number, };

/**
 * What the backend sends as text. `Opened` is followed by a Timeline envelope.
 */
export type ServerMessage = { "type": "Indexing", 
/**
 * How far along it is, from 0 to 1.
 */
progress: number, } | { "type": "Opened", 
/**
 * The protocol version, to compare with `PLAYBACK_PROTOCOL`.
 */
protocol: number, 
/**
 * How many frames the video has.
 */
frame_count: number, 
/**
 * Video length in microseconds.
 */
duration_us: number, 
/**
 * Bytes one frame takes once the viewer holds it: the sum of its plane lengths (planes are tightly packed),
 * or width x height x 4 of the delivered size when frames arrive as JPEG and are decoded to RGBA.
 */
frame_bytes: number, 
/**
 * Width of the decoded frames in pixels.
 */
width: number, 
/**
 * Height of the decoded frames in pixels.
 */
height: number, 
/**
 * Frames per second the video's stream declares; `null` when it declares none.
 */
fps: number | null, 
/**
 * Codec of the original video stream, when known and host details are allowed.
 */
source_codec?: string, 
/**
 * Problems with the video that did not stop it from opening. Only for an audience with host details.
 */
warnings: Array<string>, 
/**
 * The lanes of the entry, in order.
 */
lanes: Array<LaneInfo>, 
/**
 * What every lane starts with.
 */
lane_defaults: LaneDefaultsWire, 
/**
 * The catalogs a lane may draw with, built-ins first and Standard first among them.
 */
catalogs: Array<CatalogInfoWire>, 
/**
 * The video's PTS time base and first PTS; `null` for an image sequence.
 */
video_pts: VideoPtsWire | null, 
/**
 * How evenly the video's frames are spaced; `null` for a one-frame video.
 */
cadence: CadenceWire | null, 
/**
 * WebCodecs decoder configuration when frames are streamed as compressed `KIND_ENCODED_PACKET` envelopes;
 * omitted when frames arrive as decoded planes or JPEG.
 */
encoded?: EncodedVideoWire, } | { "type": "LaneStatus", 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * Where the load stands.
 */
status: LaneStatusWire, } | { "type": "LaneProblem", 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * What went wrong, in words for the user.
 */
reason: string, } | { "type": "Catalog", 
/**
 * The requested id.
 */
id: string, 
/**
 * Counts document changes; 0 when unavailable to this viewer. Availability is ordered by the feed, not this number.
 */
revision: number, 
/**
 * The catalog document, or `null` when no such catalog exists or it cannot be served.
 */
document: string | null, 
/**
 * Why an existing catalog cannot be served (too large, unreadable, not text); `null` otherwise.
 */
problem: string | null, 
/**
 * A document the viewer can no longer use for export. Its drawing may still be on screen.
 */
evicted?: CatalogRefWire, } | { "type": "Catalogs", 
/**
 * Built-ins first and Standard first among them, then the user's.
 */
catalogs: Array<CatalogInfoWire>, } | { "type": "Inspected", 
/**
 * Client request generation, echoed unchanged in the reply.
 */
request: number, 
/**
 * The requested source.
 */
source: number, 
/**
 * The requested revision.
 */
data_revision: number, 
/**
 * The requested sample.
 */
sample: number, 
/**
 * The requested object.
 */
entity: string, 
/**
 * What the backend knows of it.
 */
inspection: InspectionWire, } | { "type": "InspectContinued", 
/**
 * Request correlation number.
 */
request: number, 
/**
 * Bounded result, under the same frame authority as inspection.
 */
result: InspectionReadResult, } | { "type": "InspectedFields", 
/**
 * Client request generation, echoed unchanged in the reply.
 */
request: number, 
/**
 * The requested source.
 */
source: number, 
/**
 * The requested revision.
 */
data_revision: number, 
/**
 * The requested sample.
 */
sample: number, 
/**
 * The requested paths.
 */
paths: Array<string>, 
/**
 * The objects that have a leaf at the paths; `null` when the viewer does not hold this sample under this
 * revision, its authority no longer reaches it, or the search is more than the backend will do over it.
 */
objects: Array<ObjectItemsWire> | null, } | { "type": "FrameError", 
/**
 * The frame that failed.
 */
sequence_id: number, 
/**
 * The public kind.
 */
code: ErrorCode, 
/**
 * The values the code's message needs.
 */
params: ErrorParams, 
/**
 * What went wrong, in words for the user. Only for an audience with host details.
 */
reason?: string, 
/**
 * What it is about, such as the file path or the settings field key. Only for an audience with host details,
 * and only when it is about something.
 */
location?: string, } | { "type": "DataWindow", 
/**
 * The first frame.
 */
first: number, 
/**
 * The last frame.
 */
last: number, } | { "type": "Cached", 
/**
 * Sorted, disjoint, non-adjacent inclusive runs `[first, last]` of sequence ids.
 */
ranges: Array<[number, number]>, } | { "type": "Evict", 
/**
 * The viewer's source id, `LaneInfo::source`.
 */
source: number, 
/**
 * The source revision the samples belong to.
 */
data_revision: number, 
/**
 * The sample indices, ascending and distinct.
 */
samples: Array<number>, } | { "type": "Export", 
/**
 * The job from the request.
 */
job: number, 
/**
 * Where it stands.
 */
state: ExportStateWire, } | { "type": "File", 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * The request answered.
 */
request: number, 
/**
 * What the file holds, or why it cannot be asked.
 */
answer: FileAnswer, } | { "type": "LiveOpened" } & LiveOpenedWire | { "type": "LiveStatus" } & LiveStatusWire | { "type": "LiveEvents" } & LiveEventsWire | { "type": "LiveGap" } & LiveGapWire | { "type": "EntitySnapshotsUpdated", 
/**
 * Monotonic revision of the feed's entity snapshot index.
 */
revision: number, } | { "type": "Error" } & ErrorWire;

/**
 * Raised when the messages or the envelope change in a way an older frontend cannot read, or a message is added
 * that an older backend would reject.
 */
export const PLAYBACK_PROTOCOL = 16;

/**
 * "AXDV" read as a little-endian u32.
 */
export const ENVELOPE_MAGIC = 1447319617;

/**
 * The envelope format version, byte 4.
 */
export const ENVELOPE_VERSION = 1;

/**
 * Bytes of the fixed envelope head.
 */
export const ENVELOPE_HEAD_BYTES = 28;

/**
 * Where the times of a Timeline start: the head padded to a multiple of 8 for the `f64` values.
 */
export const TIMELINE_HEADER_BYTES = 32;

/**
 * Where the planes of a VideoFrame start, at least; the head plus the video header.
 */
export const VIDEO_FRAME_HEADER_BYTES = 64;

/**
 * Envelope kind: one decoded video frame.
 */
export const KIND_VIDEO_FRAME = 1;

/**
 * Envelope kind: the presentation time of every frame.
 */
export const KIND_TIMELINE = 3;

/**
 * Envelope kind: one Sample Item of one source.
 */
export const KIND_SAMPLE = 4;

/**
 * Envelope kind: one run of one lane's Frame Map.
 */
export const KIND_FRAME_MAP = 5;

/**
 * Envelope kind: one compressed video packet for client-side WebCodecs decoding.
 */
export const KIND_ENCODED_PACKET = 6;

/**
 * Flag bit 0: the frame is a keyframe.
 */
export const FLAG_KEYFRAME = 1;

/**
 * Flag bit 1: the frame is the last of the video.
 */
export const FLAG_LAST_FRAME = 2;

/**
 * Flag bit 2 of a Sample: the head's `timestamp_us` is the sample's time on the video clock.
 */
export const FLAG_SAMPLE_TIME = 4;

/**
 * Flag bit 3 of an EncodedPacket: reset and reconfigure the client's WebCodecs decoder before this packet.
 */
export const FLAG_RESET_DECODER = 8;

/**
 * Flag bit 4 of an EncodedPacket: flush the client's WebCodecs decoder after this packet so buffered frames emit.
 */
export const FLAG_FLUSH_DECODER = 16;

/**
 * Video header layout byte: planar Y, U, V with 4:2:0 subsampling.
 */
export const LAYOUT_I420 = 1;

/**
 * Video header layout byte: planar Y, then interleaved U and V.
 */
export const LAYOUT_NV12 = 2;

/**
 * Video header layout byte: one interleaved RGBA plane.
 */
export const LAYOUT_RGBA = 3;

/**
 * Video header layout byte: plane 0 is a JPEG of width x height (full-range BT.601), stride 0.
 */
export const LAYOUT_JPEG = 4;

/**
 * Video header matrix byte: BT.601 YUV to RGB.
 */
export const MATRIX_BT601 = 0;

/**
 * Video header matrix byte: BT.709 YUV to RGB.
 */
export const MATRIX_BT709 = 1;

/**
 * Where the item of a Sample starts: the head plus the sample header, a multiple of 8 so the item's typed views
 * need no copy.
 */
export const SAMPLE_HEADER_BYTES = 40;

/**
 * A Sample's `frame` when it has no frame number in its file, or one that does not fit.
 */
export const SAMPLE_NO_FRAME = 4294967295;

/**
 * Where the sample column of a FrameMap starts: the head plus the map header.
 */
export const FRAME_MAP_HEADER_BYTES = 48;

/**
 * Frames of a map chunk; a run never spans two chunks.
 */
export const FRAME_MAP_RUN_FRAMES = 256;

/**
 * Map cell: nothing belongs to the frame (read as -1 through an `Int32Array`).
 */
export const FRAME_MAP_NONE = 4294967295;

/**
 * Map cell: a dense file covers the frame with nothing (read as -2 through an `Int32Array`).
 */
export const FRAME_MAP_EMPTY = 4294967294;

/**
 * Map kind: the sample is the frame's own; also the kind of a NONE or EMPTY cell.
 */
export const MATCH_EXACT = 0;

/**
 * Map kind: an earlier sample within the tolerance.
 */
export const MATCH_TOLERATED = 1;

/**
 * Map kind: an older sample kept by sticky.
 */
export const MATCH_RETAINED = 2;

/**
 * Upper bound of `data_ahead + data_behind + 1` in a Want.
 */
export const MAX_DATA_WINDOW_FRAMES = 2048;

/**
 * Number of distinct catalog requests a playback socket keeps subscribed, most recently asked first.
 */
export const MAX_CATALOG_SUBSCRIPTIONS = 64;

/**
 * Number of catalog documents a playback socket keeps for export, including superseded revisions.
 */
export const MAX_EXPORT_CATALOGS = 16;
