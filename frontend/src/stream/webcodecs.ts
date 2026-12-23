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

/**
 * Stateful WebCodecs `VideoDecoder` wrapper owned by the playback worker.
 * Emits `ProtocolVideoFrame`s carrying transferable `ImageBitmap`s for frames inside the viewer's `Want` window.
 */
export class EncodedDecoder {
  readonly #decoder: VideoDecoder;
  readonly #config: VideoDecoderConfig;
  readonly #meta = new Map<number, PacketMeta>();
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

  /** Updates the viewer's `Want` window so out-of-window pre-roll frames are dropped without GPU readback. */
  want(window: Window): void {
    this.#window = window;
  }

  /** Feeds one compressed packet in container decode order into `VideoDecoder`. */
  feed(packet: EncodedPacket): void {
    if (this.#closed || this.#decoder.state === "closed") return;
    try {
      if (packet.reset) {
        this.#meta.clear();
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
    if (this.#decoder.state !== "closed") {
      try {
        this.#decoder.close();
      } catch {
        // Already closed or errored.
      }
    }
  }

  #wanted(sequenceId: number): boolean {
    if (!this.#window) return true;
    const { playhead, ahead, behind } = this.#window;
    return sequenceId >= playhead - behind && sequenceId <= playhead + ahead;
  }

  #handleOutput(vf: globalThis.VideoFrame): void {
    const sequenceId = vf.timestamp;
    const meta = this.#meta.get(sequenceId);
    this.#meta.delete(sequenceId);

    if (this.#closed || !this.#wanted(sequenceId)) {
      vf.close();
      return;
    }

    const width = vf.displayWidth || vf.codedWidth;
    const height = vf.displayHeight || vf.codedHeight;
    void createImageBitmap(vf)
      .then((bitmap) => {
        if (this.#closed || !this.#wanted(sequenceId)) {
          bitmap.close();
          return;
        }
        this.onFrame({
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
        });
      })
      .catch((err: unknown) => {
        if (!this.#closed) this.onError(`WebCodecs bitmap creation failed: ${String(err)}`);
      })
      .finally(() => {
        vf.close();
      });
  }
}
