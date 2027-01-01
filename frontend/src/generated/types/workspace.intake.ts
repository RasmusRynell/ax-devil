// Generated from workspace::intake by make; do not edit.

/**
 * An overlay file the user chose to add to a video.
 */
export type NewOverlayWire = { 
/**
 * The overlay file.
 */
path: string, 
/**
 * The decoder handler id; `None` picks the only decoder for the file's extension.
 */
handler: string | null, 
/**
 * The lane's name; `None` names it after the file's stem, numbered ` (2)`, ` (3)` when an earlier overlay of the
 * same video has that name, whether it is the same file (shown under several catalogs, filters or themes) or
 * another file of the same name in another folder.
 */
label: string | null, 
/**
 * Omit for a new lane. An edit carries back the existing slot even when the file changes.
 */
slot?: string, 
/**
 * Options handed to the decoder, checked against its form when the lane opens.
 */
options: Record<string, unknown>, };
