/**
 * The playback socket's thread. It owns the WebSocket, parses the head of every message, and hands frames, the
 * timeline, Sample Items and Frame Maps to the main thread by transferring the received buffer, so the browser's one
 * copy per message is the only one. A frame sent as a JPEG is decoded to RGBA here first, in the order the `Inbox`
 * keeps. The main thread's rendering, clock and typing never queue behind receiving; the rules of the stream live in
 * playback/stream.ts.
 */

import { decodeJpeg } from "./jpeg";
import type { Window } from "./FrameBuffer";
import type { ClientMessage, EncodedVideoWire } from "./protocol";
import { EncodedDecoder, probeSupportedWebCodecs } from "./webcodecs";
import { decode, Inbox, transferablesOf, type Incoming, type Received } from "./wire";

export type ToWorker =
  | { type: "connect"; url: string }
  | { type: "send"; message: ClientMessage }
  | { type: "close" };

interface Scope {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: Incoming, transfer: Transferable[]): void;
  close(): void;
}
const scope = self as unknown as Scope;

let socket: WebSocket | undefined;
let held: string[] = [];
let opening = false;
let encodedDecoder: EncodedDecoder | undefined;
let lastWindow: Window | undefined;

function flushHeld(): void {
  if (opening || socket?.readyState !== WebSocket.OPEN) return;
  for (const text of held) socket.send(text);
  held = [];
}

function sendJson(message: ClientMessage): void {
  const text = JSON.stringify(message);
  if (!opening && socket?.readyState === WebSocket.OPEN) socket.send(text);
  else held.push(text);
}

function startDecoder(info: EncodedVideoWire): void {
  encodedDecoder?.close();
  // Configuration can fail inside the constructor. Leave queued packets without a decoder in that case too.
  let failed = false;
  const fallback = () => {
    if (failed) return;
    failed = true;
    encodedDecoder = undefined;
    sendJson({ type: "FallbackToJpeg" });
  };
  try {
    const decoder = new EncodedDecoder(
      info,
      (frame) => deliver({ type: "envelope", envelope: { kind: "frame", frame } }),
      fallback,
    );
    if (!failed) encodedDecoder = decoder;
  } catch {
    fallback();
  }
  if (lastWindow) encodedDecoder?.want(lastWindow);
}

function deliver(incoming: Incoming): void {
  if (incoming.type === "closed") {
    encodedDecoder?.close();
    encodedDecoder = undefined;
  }
  const transfer = incoming.type === "envelope" ? transferablesOf(incoming.envelope) : [];
  scope.postMessage(incoming, transfer);
  if (incoming.type === "closed") scope.close();
}

async function settle(received: Received): Promise<Incoming> {
  if (received.type === "encoded") {
    return { type: "malformed", reason: "encoded packet routed to JPEG settler" };
  }
  if (received.type !== "jpeg") return received;
  try {
    return {
      type: "envelope",
      envelope: { kind: "frame", frame: await decodeJpeg(received.frame) },
    };
  } catch (error) {
    return { type: "malformed", reason: `a JPEG frame does not decode: ${String(error)}` };
  }
}

const inbox = new Inbox(settle, deliver);

scope.onmessage = ({ data }) => {
  if (data.type === "connect") {
    const opened = new WebSocket(data.url);
    socket = opened;
    opened.binaryType = "arraybuffer";
    opened.onopen = () => flushHeld();
    opened.onmessage = ({ data: received }: MessageEvent<string | ArrayBuffer>) => {
      const incoming = decode(received);
      if (!incoming) return;
      if (incoming.type === "encoded") {
        encodedDecoder?.feed(incoming.packet);
        return;
      }
      if (
        incoming.type === "message" &&
        incoming.message.type === "Opened" &&
        incoming.message.encoded
      ) {
        startDecoder(incoming.message.encoded);
      }
      inbox.push(incoming);
    };
    opened.onclose = ({ code }) => inbox.push({ type: "closed", code });
  } else if (data.type === "send") {
    if (data.message.type === "Want") {
      lastWindow = data.message;
      inbox.want(data.message);
      encodedDecoder?.want(data.message);
    }
    if (data.message.type === "Open" && data.message.webcodecs === undefined) {
      const openMessage = data.message;
      opening = true;
      void probeSupportedWebCodecs().then((webcodecs) => {
        opening = false;
        const text = JSON.stringify({ ...openMessage, webcodecs });
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(text);
          flushHeld();
        } else {
          held.unshift(text);
        }
      });
      return;
    }
    sendJson(data.message);
  } else {
    encodedDecoder?.close();
    encodedDecoder = undefined;
    socket?.close();
  }
};
