/**
 * WebCodecs `VideoDecoder` integration for the playback worker.
 *
 * Probing runs once per worker to advertise supported codec families in `ClientMessage::Open.webcodecs`. When the
 * backend negotiates `Opened.encoded`, `EncodedDecoder` feeds container-order `KIND_ENCODED_PACKET` chunks into the
 * browser's hardware-accelerated `VideoDecoder` using `sequenceId` as `EncodedVideoChunk.timestamp` so decoded frames
 * carry their exact `sequenceId` across B-frame reordering. Decoded in-window hardware frames are converted to
 * `ImageBitmap` and immediately closed so the hardware surface pool never stalls; pre-roll frames outside the active
 * `Want` window are closed immediately without copying.
 */

import type { Window } from "./FrameBuffer";
import type { EncodedPacket, EncodedVideoWire, VideoFrame as ProtocolVideoFrame } from "./protocol";

const EMPTY = new Uint8Array(0);

const CODEC_PROBES: ReadonlyArray<{ family: string; codecs: readonly string[] }> = [
  { family: "h264", codecs: ["avc1.64002a", "avc1.42001e"] },
  { family: "hevc", codecs: ["hvc1.1.6.L120.90"] },
  { family: "vp9", codecs: ["vp09.00.10.08"] },
  { family: "av1", codecs: ["av01.0.08M.08"] },
];

let cachedSupport: Promise<string[]> | undefined;

/**
 * Probes which WebCodecs video codec families this runtime supports (`h264`, `hevc`, `vp9`, `av1`).
 * Returns `[]` when WebCodecs is unavailable (for example over plain HTTP on a LAN host).
 */
export function probeSupportedWebCodecs(): Promise<string[]> {
  if (cachedSupport !== undefined) return cachedSupport;
  cachedSupport = (async () => {
    if (
      typeof VideoDecoder === "undefined" ||
      typeof VideoDecoder.isConfigSupported !== "function"
    ) {
      return [];
    }
    const results = await Promise.all(
      CODEC_PROBES.map(async ({ family, codecs }) => {
        for (const codec of codecs) {
          try {
            const support = await VideoDecoder.isConfigSupported({ codec });
            if (support.supported) return family;
          } catch {
            // Unsupported codec string or disabled hardware path; try next fallback.
          }
        }
        return null;
      }),
    );
    return results.filter((family): family is string => family !== null);
  })();
  return cachedSupport;
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

type PacketMeta = {
  timestampUs: number;
  keyframe: boolean;
  last: boolean;
  bytes: number;
};

// Allow bursts of compressed pre-roll, but bound both long runs of tiny packets and large keyframes.
const MAX_PENDING_PACKETS = 1024;
const MAX_PENDING_PACKET_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_BITMAPS = 32;
const MAX_PENDING_BITMAP_BYTES = 256 * 1024 * 1024;
const MAX_LOOKAHEAD_FRAMES = 16;
const PLAYHEAD_STALL_MS = 3_000;

/**
 * Stateful WebCodecs `VideoDecoder` wrapper owned by the playback worker.
 * Emits `ProtocolVideoFrame`s carrying transferable `ImageBitmap`s for frames inside the viewer's `Want` window,
 * holding any lookahead reference frames decoded slightly ahead of the window until `want` advances to include them.
 */
export class EncodedDecoder {
  readonly #decoder: VideoDecoder;
  readonly #config: VideoDecoderConfig;
  readonly #frameBytes: number;
  // An open GOP can replay its reference keyframe while the previous flush is still draining.
  readonly #meta = new Map<number, PacketMeta[]>();
  readonly #copying = new Set<number>();
  readonly #lookahead = new Map<number, ProtocolVideoFrame>();
  #stallTimer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;
  #submitted = 0;
  #received = 0;
  #pendingPacketBytes = 0;
  // Bitmap copies cannot be cancelled. They count against both limits across seeks until they settle.
  #pendingBitmaps = 0;
  #pendingBitmapBytes = 0;
  #window: Window | undefined;
  #awaitingKey = true;
  #closed = false;

  constructor(
    info: EncodedVideoWire,
    private readonly onFrame: (frame: ProtocolVideoFrame) => void,
    private readonly onError: (reason: string) => void,
  ) {
    this.#frameBytes = info.coded_width * info.coded_height * 4;
    this.#config = {
      codec: info.codec,
      codedWidth: info.coded_width,
      codedHeight: info.coded_height,
      optimizeForLatency: true,
      ...(info.description_b64 ? { description: decodeBase64(info.description_b64) } : {}),
    };
    this.#decoder = new VideoDecoder({
      output: (vf) => {
        // createImageBitmap snapshots the pixels before returning its promise.
        void this.#handleOutput(vf);
        vf.close();
      },
      error: (err) => this.#fail(`WebCodecs decode error: ${err.message}`),
    });
    try {
      this.#decoder.configure(this.#config);
    } catch (err) {
      this.#fail(`WebCodecs configure error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Updates the viewer's `Want` window, dropping any held lookahead frames that fell behind it and delivering any
   * lookahead frames that have now entered the window.
   */
  want(window: Window): void {
    this.#window = window;
    this.#flushLookahead();
    this.#watchPlayhead();
  }

  // A paused window may end before the browser releases a buffered picture. Only watch a submitted
  // playhead, and give actual decoder or bitmap progress (never a repeated Want) a fresh interval.
  #watchPlayhead(progress = false): void {
    const id = this.#window?.playhead;
    const pending = id !== undefined && (this.#meta.has(id) || this.#copying.has(id));
    if (this.#stallTimer !== undefined) {
      if (pending && !progress) return;
      clearTimeout(this.#stallTimer);
      this.#stallTimer = undefined;
    }
    if (pending) {
      this.#stallTimer = setTimeout(
        () => this.#fail("WebCodecs stopped producing the requested frame"),
        PLAYHEAD_STALL_MS,
      );
    }
  }

  /** Feeds one compressed packet in container decode order into `VideoDecoder`. */
  feed(packet: EncodedPacket): void {
    if (this.#closed) return;
    try {
      if (packet.reset) {
        this.#discard();
        this.#decoder.reset();
        this.#decoder.configure(this.#config);
        this.#awaitingKey = true;
      }
      if (this.#awaitingKey && !packet.keyframe) return;

      if (
        this.#submitted - this.#received >= MAX_PENDING_PACKETS ||
        this.#pendingPacketBytes + packet.data.byteLength > MAX_PENDING_PACKET_BYTES
      ) {
        this.#fail("WebCodecs decoder backlog exceeded its limit");
        return;
      }
      const entries = this.#meta.get(packet.sequenceId) ?? [];
      entries.push({
        timestampUs: packet.timestampUs,
        keyframe: packet.keyframe,
        last: packet.last,
        bytes: packet.data.byteLength,
      });
      this.#meta.set(packet.sequenceId, entries);
      this.#submitted++;
      this.#pendingPacketBytes += packet.data.byteLength;

      const chunk = new EncodedVideoChunk({
        type: packet.keyframe ? "key" : "delta",
        timestamp: packet.sequenceId,
        data: packet.data,
      });
      this.#decoder.decode(chunk);
      this.#awaitingKey = false;
      if (packet.sequenceId === this.#window?.playhead) this.#watchPlayhead();

      if (packet.flush) {
        // Per W3C WebCodecs spec, the first chunk decoded after flush() must be a keyframe.
        this.#awaitingKey = true;
        void this.#flush(this.#generation, this.#submitted);
      }
    } catch (err) {
      this.#fail(`WebCodecs decode error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #flush(generation: number, submitted: number): Promise<void> {
    try {
      await this.#decoder.flush();
      if (generation === this.#generation && this.#received < submitted) {
        this.#fail("WebCodecs flush finished with missing frames");
      }
    } catch (err) {
      if (generation === this.#generation) this.#fail(`WebCodecs flush error: ${String(err)}`);
    }
  }

  #fail(reason: string): void {
    if (this.#closed) return;
    this.close();
    this.onError(reason);
  }

  /** Closes the underlying `VideoDecoder` and releases resources. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#discard();
    if (this.#decoder.state !== "closed") {
      try {
        this.#decoder.close();
      } catch {
        // Already closed or errored.
      }
    }
  }

  #beforeWindow(sequenceId: number): boolean {
    if (!this.#window) return false;
    return sequenceId < this.#window.playhead - this.#window.behind;
  }

  #afterWindow(sequenceId: number): boolean {
    if (!this.#window) return false;
    return sequenceId > this.#window.playhead + this.#window.ahead;
  }

  #discard(): void {
    this.#generation++;
    this.#submitted = 0;
    this.#received = 0;
    this.#pendingPacketBytes = 0;
    this.#meta.clear();
    this.#copying.clear();
    this.#watchPlayhead();
    for (const frame of this.#lookahead.values()) frame.bitmap?.close();
    this.#lookahead.clear();
  }

  #holdLookahead(frame: ProtocolVideoFrame): void {
    const existing = this.#lookahead.get(frame.sequenceId);
    existing?.bitmap?.close();
    this.#lookahead.set(frame.sequenceId, frame);
    while (this.#lookahead.size > MAX_LOOKAHEAD_FRAMES) {
      const oldestKey = this.#lookahead.keys().next().value;
      if (oldestKey === undefined) break;
      this.#lookahead.get(oldestKey)?.bitmap?.close();
      this.#lookahead.delete(oldestKey);
    }
  }

  #flushLookahead(): void {
    if (this.#closed || this.#lookahead.size === 0) return;
    for (const [sequenceId, frame] of this.#lookahead) {
      if (this.#beforeWindow(sequenceId)) {
        frame.bitmap?.close();
        this.#lookahead.delete(sequenceId);
      } else if (!this.#afterWindow(sequenceId)) {
        this.#lookahead.delete(sequenceId);
        this.onFrame(frame);
      }
    }
  }

  async #handleOutput(vf: globalThis.VideoFrame): Promise<void> {
    if (this.#closed) return;
    const sequenceId = vf.timestamp;
    const entries = this.#meta.get(sequenceId);
    const meta = entries?.shift();
    if (!meta) {
      this.#fail("WebCodecs returned a frame without a matching packet");
      return;
    }
    if (!entries?.length) this.#meta.delete(sequenceId);
    this.#received++;
    this.#pendingPacketBytes -= meta.bytes;

    // Pre-roll frames strictly before the window are never needed; close without GPU readback.
    if (this.#beforeWindow(sequenceId)) {
      this.#watchPlayhead(true);
      return;
    }
    const width = vf.displayWidth || vf.codedWidth;
    const height = vf.displayHeight || vf.codedHeight;
    const byteLength = width * height * 4;
    // An anamorphic display size can exceed the coded dimensions used to budget the entire window.
    if (byteLength > this.#frameBytes) {
      this.#fail("WebCodecs display size exceeds the negotiated frame budget");
      return;
    }
    if (
      this.#pendingBitmaps >= MAX_PENDING_BITMAPS ||
      this.#pendingBitmapBytes + byteLength > MAX_PENDING_BITMAP_BYTES
    ) {
      this.#fail("WebCodecs bitmap backlog exceeded its limit");
      return;
    }

    const generation = this.#generation;
    this.#copying.add(sequenceId);
    this.#watchPlayhead(true);
    this.#pendingBitmaps++;
    this.#pendingBitmapBytes += byteLength;
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(vf);
      if (generation !== this.#generation || this.#beforeWindow(sequenceId)) {
        bitmap.close();
        return;
      }
      const frame: ProtocolVideoFrame = {
        sequenceId,
        timestampUs: meta.timestampUs,
        keyframe: meta.keyframe,
        last: meta.last,
        width,
        height,
        format: "rgba",
        matrix: "bt709",
        fullRange: true,
        strides: [width * 4, 0, 0],
        planes: [EMPTY, EMPTY, EMPTY],
        bitmap,
        byteLength,
      };
      if (this.#afterWindow(sequenceId)) this.#holdLookahead(frame);
      else this.onFrame(frame);
    } catch (err) {
      bitmap?.close();
      if (generation === this.#generation) {
        this.#fail(`WebCodecs bitmap creation failed: ${String(err)}`);
      }
    } finally {
      this.#pendingBitmaps--;
      this.#pendingBitmapBytes -= byteLength;
      if (generation === this.#generation) {
        this.#copying.delete(sequenceId);
        this.#watchPlayhead(true);
      }
    }
  }
}
