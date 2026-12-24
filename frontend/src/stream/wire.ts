/** What the playback socket delivers to the stream, parsed where it was received. */

import {
  EnvelopeError,
  parseEnvelope,
  releaseFrame,
  type ClientMessage,
  type EncodedPacket,
  type Envelope,
  type JpegFrame,
  type ServerMessage,
} from "./protocol";
import type { Window } from "./FrameBuffer";

/** Maximum offline JPEG frames decoded concurrently in the worker's browser decoder pool. */
const MAX_CONCURRENT_DECODES = 4;

export type Incoming =
  | { type: "message"; message: ServerMessage }
  | { type: "envelope"; envelope: Envelope }
  /** A message that breaks the protocol; `recoverable: "webcodecs"` reopens with JPEG fallback instead of failing. */
  | { type: "malformed"; reason: string; recoverable?: "webcodecs" }
  /** The socket closed, however it ended; `code` is its close code, 1006 when it dropped without one. */
  | { type: "closed"; code: number };

/** What one socket message holds: what the stream handles, or a frame/packet the socket's thread decodes first. */
export type Received =
  | Incoming
  | { type: "jpeg"; frame: JpegFrame }
  | { type: "encoded"; packet: EncodedPacket };

/** One socket to the backend. Messages sent before it is open are held until it is. */
export interface Connection {
  send(message: ClientMessage): void;
  close(): void;
}

/** Opens a socket and reports everything it receives, in order. */
export type Connect = (onIncoming: (incoming: Incoming) => void) => Connection;

/**
 * Coordinates delivery of received socket messages on the worker thread.
 *
 * Non-JPEG messages (control, inspection, file queries, samples, frame maps, timeline, close) bypass JPEG decoding
 * and deliver immediately so they are never head-of-line blocked by video frames. Offline JPEG frames decode with
 * bounded concurrency and drop outside the newest `Want` window; live streams keep only their newest waiting frame.
 */
export class Inbox {
  #waiting: Array<Extract<Received, { type: "jpeg" }>> = [];
  #inFlight = 0;
  #live = false;
  #closed = false;
  #window: Window | undefined;

  constructor(
    private readonly settle: (received: Received) => Promise<Incoming>,
    private readonly deliver: (incoming: Incoming) => void,
  ) {}

  /** Delivers control/overlay/raw messages immediately and schedules JPEG frames for decoding. */
  push(received: Received): void {
    if (this.#closed) return;
    if (received.type === "encoded") return;
    if (received.type !== "jpeg") {
      if (received.type === "message" && received.message.type === "LiveOpened") this.#live = true;
      if (received.type === "closed") {
        this.#closed = true;
        this.#waiting = [];
      }
      this.deliver(received);
      return;
    }
    if (this.#live) {
      this.#waiting = [received];
    } else {
      if (!this.#wanted(received.frame.sequenceId)) return;
      this.#waiting.push(received);
    }
    this.#pump();
  }

  /** Records the window of a `Want` the viewer sent and drops the waiting frames outside it. */
  want(window: Window): void {
    this.#window = window;
    this.#waiting = this.#waiting.filter((waiting) => this.#wanted(waiting.frame.sequenceId));
  }

  #wanted(sequenceId: number): boolean {
    if (!this.#window) return true;
    const { playhead, ahead, behind } = this.#window;
    return sequenceId >= playhead - behind && sequenceId <= playhead + ahead;
  }

  #pump(): void {
    const limit = this.#live ? 1 : MAX_CONCURRENT_DECODES;
    while (!this.#closed && this.#inFlight < limit && this.#waiting.length > 0) {
      const next = this.#waiting.shift();
      if (!next) break;
      if (!this.#live && !this.#wanted(next.frame.sequenceId)) continue;
      this.#inFlight++;
      void this.settle(next).then((settled) => {
        this.#inFlight--;
        const dropped =
          this.#closed ||
          (!this.#live &&
            settled.type === "envelope" &&
            settled.envelope.kind === "frame" &&
            !this.#wanted(settled.envelope.frame.sequenceId));
        if (dropped) {
          if (settled.type === "envelope" && settled.envelope.kind === "frame")
            releaseFrame(settled.envelope.frame);
        } else {
          this.deliver(settled);
        }
        this.#pump();
      });
    }
  }
}

/** Turns one received socket message into what the stream handles; `null` for kinds this client ignores. */
export function decode(data: string | ArrayBuffer): Received | null {
  try {
    if (typeof data === "string")
      return { type: "message", message: JSON.parse(data) as ServerMessage };
    const envelope = parseEnvelope(data);
    if (envelope?.kind === "jpeg") return { type: "jpeg", frame: envelope.frame };
    if (envelope?.kind === "encoded") return { type: "encoded", packet: envelope.packet };
    return envelope ? { type: "envelope", envelope } : null;
  } catch (error) {
    if (error instanceof EnvelopeError || error instanceof SyntaxError)
      return { type: "malformed", reason: error.message };
    throw error;
  }
}

/** The Transferable objects behind an envelope, which a worker transfers to the main thread instead of copying. */
export function transferablesOf(envelope: Envelope): Transferable[] {
  switch (envelope.kind) {
    case "frame":
      return envelope.frame.bitmap
        ? [envelope.frame.bitmap]
        : [envelope.frame.planes[0].buffer as ArrayBuffer];
    case "timeline":
      return [envelope.times.buffer as ArrayBuffer];
    case "sample":
      return [envelope.item.buffer as ArrayBuffer];
    case "map":
      return [envelope.samples.buffer as ArrayBuffer];
  }
}
