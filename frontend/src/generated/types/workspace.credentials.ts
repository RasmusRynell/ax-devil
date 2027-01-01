// Generated from workspace::credentials by make; do not edit.

/**
 * A password or other secret. `Debug` prints `***` and there is no `Display`, so it cannot reach a log by accident.
 * It is read from a request as typed, but serializes only when [`shareable`](Self::shareable) and fails otherwise,
 * so a literal never reaches the frontend. Only [`expose`](Self::expose) reads it for a connection or local launch.
 */
export type WireSecret = string;
