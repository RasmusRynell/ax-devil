// Generated from api_types::playback::export by make; do not edit.

import type { ErrorWire } from "./api_types.error";
import type { LaneStyleWire } from "./export.render";

/**
 * A catalog document as the backend served it to the viewer: the export draws with exactly that text.
 */
export type CatalogRefWire = { 
/**
 * The catalog id, such as `built-in:standard`.
 */
id: string, 
/**
 * The revision of the document the viewer was served.
 */
revision: number, };

/**
 * What an export writes.
 */
export type ExportFormatWire = { "format": "Mp4", 
/**
 * The quality preset.
 */
quality: ExportQualityWire, } | { "format": "Png" };

/**
 * One lane an export draws.
 */
export type ExportLaneWire = { 
/**
 * The lane's position in `Opened.lanes`.
 */
lane: number, 
/**
 * The catalog the lane draws with.
 */
catalog: CatalogRefWire, 
/**
 * How the lane looks.
 */
style: LaneStyleWire, 
/**
 * The lane's policy revision; the backend refuses the export when it differs from its own.
 */
policy_revision: number, 
/**
 * The source revision the viewer holds, absent for a plain lane; the backend refuses the export when it differs.
 */
data_revision: number | null, };

/**
 * How good the video is: H.264 constant quality, from the largest file to the smallest.
 */
export type ExportQualityWire = "lossless" | "high" | "balanced" | "small";

/**
 * Starts an export of the viewer's video with the lanes named, frozen as the viewer holds them; progress and the
 * result arrive as `Export` messages. Owners only; one export runs per backend.
 */
export type ExportRequestWire = { 
/**
 * Names the job in its `Export` messages.
 */
job: number, 
/**
 * The lanes to draw, in the order they tile.
 */
lanes: Array<ExportLaneWire>, 
/**
 * The first frame, a sequence id.
 */
first: number, 
/**
 * The last frame, inclusive; equal to `first` for a PNG.
 */
last: number, 
/**
 * What to write.
 */
format: ExportFormatWire, 
/**
 * Where to write it on the backend's machine: an absolute path.
 */
path: string, };

/**
 * Where an export job stands.
 */
export type ExportStateWire = { "state": "Running", 
/**
 * Frames written.
 */
done: number, 
/**
 * Frames in the range.
 */
total: number, } | { "state": "Done" } | { "state": "Cancelled" } | { "state": "Failed" } & ErrorWire;
