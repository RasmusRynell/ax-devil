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
};

const MAX_LOOKAHEAD_FRAMES = 16;

/**
 * Stateful WebCodecs `VideoDecoder` wrapper owned by the playback worker.
 * Emits `ProtocolVideoFrame`s carrying transferable `ImageBitmap`s for frames inside the viewer's `Want` window,
 * holding any lookahead reference frames decoded slightly ahead of the window until `want` advances to include them.
 */
export class EncodedDecoder {
  readonly #decoder: VideoDecoder;
  readonly #config: VideoDecoderConfig;
  readonly #meta = new Map<number, PacketMeta>();
  readonly #lookahead = new Map<number, ProtocolVideoFrame>();
  #window: Window | undefined;
  #awaitingKey = true;
  #closed = false;

  constructor(
    info: EncodedVideoWire,
    private readonly onFrame: (frame: ProtocolVideoFrame) => void,
    private readonly onError: (reason: string) => void,
  ) {
    this.#config = {
      codec: info.codec,
      codedWidth: info.coded_width,
      codedHeight: info.coded_height,
      optimizeForLatency: true,
      ...(info.description_b64 ? { description: decodeBase64(info.description_b64) } : {}),
    };
    this.#decoder = new VideoDecoder({
      output: (vf) => this.#handleOutput(vf),
      error: (err) => {
        if (!this.#closed) this.onError(`WebCodecs decode error: ${err.message}`);
      },
    });
    try {
      this.#decoder.configure(this.#config);
    } catch (err) {
      this.#closed = true;
      this.onError(
        `WebCodecs configure error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Updates the viewer's `Want` window, dropping any held lookahead frames that fell behind it and delivering any
   * lookahead frames that have now entered the window.
   */
  want(window: Window): void {
    this.#window = window;
    this.#flushLookahead();
  }

  /** Feeds one compressed packet in container decode order into `VideoDecoder`. */
  feed(packet: EncodedPacket): void {
    if (this.#closed || this.#decoder.state === "closed") return;
    try {
      if (packet.reset) {
        this.#meta.clear();
        this.#clearLookahead();
        this.#decoder.reset();
        this.#decoder.configure(this.#config);
        this.#awaitingKey = true;
      }
      if (this.#awaitingKey && !packet.keyframe) return;

      this.#meta.set(packet.sequenceId, {
        timestampUs: packet.timestampUs,
        keyframe: packet.keyframe,
        last: packet.last,
      });
      // Prevent unbounded growth if the browser drops a corrupt frame without emitting it.
      if (this.#meta.size > 1024) {
        const oldest = this.#meta.keys().next().value;
        if (oldest !== undefined) this.#meta.delete(oldest);
      }

      const chunk = new EncodedVideoChunk({
        type: packet.keyframe ? "key" : "delta",
        timestamp: packet.sequenceId,
        data: packet.data,
      });
      this.#decoder.decode(chunk);
      this.#awaitingKey = false;

      if (packet.flush) {
        // Per W3C WebCodecs spec, the first chunk decoded after flush() must be a keyframe.
        this.#awaitingKey = true;
        void this.#decoder.flush().catch((err: unknown) => {
          if (!this.#closed && !(err instanceof DOMException && err.name === "AbortError")) {
            this.onError(`WebCodecs flush error: ${String(err)}`);
          }
        });
      }
    } catch (err) {
      this.#closed = true;
      this.onError(`WebCodecs decode error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Closes the underlying `VideoDecoder` and releases resources. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#meta.clear();
    this.#clearLookahead();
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

  #clearLookahead(): void {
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

  #handleOutput(vf: globalThis.VideoFrame): void {
    const sequenceId = vf.timestamp;
    const meta = this.#meta.get(sequenceId);
    this.#meta.delete(sequenceId);

    // Pre-roll frames strictly before the window are never needed; close without GPU readback.
    if (this.#closed || this.#beforeWindow(sequenceId)) {
      vf.close();
      return;
    }

    const width = vf.displayWidth || vf.codedWidth;
    const height = vf.displayHeight || vf.codedHeight;
    void createImageBitmap(vf)
      .then((bitmap) => {
        if (this.#closed || this.#beforeWindow(sequenceId)) {
          bitmap.close();
          return;
        }
        const frame: ProtocolVideoFrame = {
          sequenceId,
          timestampUs: meta?.timestampUs ?? 0,
          keyframe: meta?.keyframe ?? false,
          last: meta?.last ?? false,
          width,
          height,
          format: "rgba",
          matrix: "bt709",
          fullRange: true,
          strides: [width * 4, 0, 0],
          planes: [EMPTY, EMPTY, EMPTY],
          bitmap,
          byteLength: width * height * 4,
        };
        if (this.#afterWindow(sequenceId)) {
          this.#holdLookahead(frame);
        } else {
          this.onFrame(frame);
        }
      })
      .catch((err: unknown) => {
        if (!this.#closed) this.onError(`WebCodecs bitmap creation failed: ${String(err)}`);
      })
      .finally(() => {
        vf.close();
      });
  }
}
