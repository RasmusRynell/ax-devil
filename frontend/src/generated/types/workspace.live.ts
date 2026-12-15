// Generated from workspace::live by make; do not edit.

/**
 * Which kind of overlay a live video has: what a new stream gets when the user did not choose, and what an audience
 * without host details is told of a stream's overlay.
 */
export type LiveOverlayKind = "none" | "rtsp" | "mqtt" | "datahub";

/**
 * The protocol of the camera's web interface and DataHub.
 */
export type LiveProtocol = "http" | "https";

/**
 * Which door of the camera a stream comes through, when it has no stream URL of its own (the URL's scheme decides).
 */
export type LiveRtspRoute = "direct" | "web_api";
