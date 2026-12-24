import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  ENVELOPE_HEAD_BYTES,
  ENVELOPE_MAGIC,
  ENVELOPE_VERSION,
  FLAG_FLUSH_DECODER,
  FLAG_KEYFRAME,
  FLAG_LAST_FRAME,
  FLAG_RESET_DECODER,
  KIND_ENCODED_PACKET,
  parseEnvelope,
  type VideoFrame as ProtocolVideoFrame,
} from "./protocol";
import { EncodedDecoder } from "./webcodecs";

function buildEncodedEnvelope(
  sequenceId: number,
  timestampUs: number,
  flags: number,
  payload: Uint8Array,
): ArrayBuffer {
  const buf = new ArrayBuffer(ENVELOPE_HEAD_BYTES + payload.length);
  const view = new DataView(buf);
  view.setUint32(0, ENVELOPE_MAGIC, true);
  view.setUint8(4, ENVELOPE_VERSION);
  view.setUint8(5, KIND_ENCODED_PACKET);
  view.setUint16(6, ENVELOPE_HEAD_BYTES, true);
  view.setUint32(8, sequenceId >>> 0, true);
  view.setUint32(12, Math.floor(sequenceId / 2 ** 32), true);
  view.setUint32(16, timestampUs >>> 0, true);
  view.setInt32(20, Math.floor(timestampUs / 2 ** 32), true);
  view.setUint32(24, flags, true);
  new Uint8Array(buf, ENVELOPE_HEAD_BYTES).set(payload);
  return buf;
}

describe("KIND_ENCODED_PACKET protocol parsing", () => {
  it("parses sequenceId, timestampUs, flags, and payload slice", () => {
    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x65, 0x88]);
    const flags = FLAG_KEYFRAME | FLAG_RESET_DECODER | FLAG_FLUSH_DECODER | FLAG_LAST_FRAME;
    const parsed = parseEnvelope(buildEncodedEnvelope(42, 840_000, flags, payload));
    expect(parsed).toEqual({
      kind: "encoded",
      packet: {
        sequenceId: 42,
        timestampUs: 840_000,
        keyframe: true,
        last: true,
        reset: true,
        flush: true,
        data: payload,
      },
    });
  });
});

describe("EncodedDecoder", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("drops out-of-window pre-roll frames without bitmap copy, preserves B-frame sequenceId, and handles reset/flush", async () => {
    let outputCb: ((vf: globalThis.VideoFrame) => void) | undefined;
    const calls: string[] = [];
    const decodedTimestamps: number[] = [];

    class FakeEncodedVideoChunk {
      readonly type: string;
      readonly timestamp: number;
      readonly data: AllowSharedBufferSource;
      constructor(init: EncodedVideoChunkInit) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    }

    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      constructor(init: VideoDecoderInit) {
        outputCb = init.output;
      }
      configure(): void {
        this.state = "configured";
        calls.push("configure");
      }
      decode(chunk: FakeEncodedVideoChunk): void {
        decodedTimestamps.push(chunk.timestamp);
        calls.push(`decode:${chunk.type}:${chunk.timestamp}`);
      }
      reset(): void {
        calls.push("reset");
      }
      async flush(): Promise<void> {
        calls.push("flush");
      }
      close(): void {
        this.state = "closed";
        calls.push("close");
      }
    }

    const createdBitmaps = vi.fn(async () => ({ close: vi.fn() }) as unknown as ImageBitmap);
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("createImageBitmap", createdBitmaps);

    const emitted: ProtocolVideoFrame[] = [];
    const errors: string[] = [];
    const decoder = new EncodedDecoder(
      {
        codec: "avc1.64002a",
        description_b64: "AQ==",
        coded_width: 1920,
        coded_height: 1080,
        has_b_frames: 2,
      },
      (frame) => emitted.push(frame),
      (reason) => errors.push(reason),
    );

    // Active window is frames [9..11]; frame 0 is pre-roll and must be closed immediately.
    decoder.want({ playhead: 10, ahead: 1, behind: 1 });
    decoder.feed({
      sequenceId: 0,
      timestampUs: 0,
      keyframe: true,
      last: false,
      reset: false,
      flush: false,
      data: new Uint8Array([1]),
    });
    // B-frame decode order: 11 arrives before 10.
    decoder.feed({
      sequenceId: 11,
      timestampUs: 220_000,
      keyframe: false,
      last: false,
      reset: false,
      flush: false,
      data: new Uint8Array([2]),
    });
    decoder.feed({
      sequenceId: 10,
      timestampUs: 200_000,
      keyframe: false,
      last: true,
      reset: false,
      flush: true,
      data: new Uint8Array([3]),
    });

    const closePreRoll = vi.fn();
    const close10 = vi.fn();
    const close11 = vi.fn();
    outputCb?.({
      timestamp: 0,
      displayWidth: 1920,
      displayHeight: 1080,
      codedWidth: 1920,
      codedHeight: 1080,
      close: closePreRoll,
    } as unknown as globalThis.VideoFrame);
    outputCb?.({
      timestamp: 10,
      displayWidth: 1920,
      displayHeight: 1080,
      codedWidth: 1920,
      codedHeight: 1080,
      close: close10,
    } as unknown as globalThis.VideoFrame);
    outputCb?.({
      timestamp: 11,
      displayWidth: 1920,
      displayHeight: 1080,
      codedWidth: 1920,
      codedHeight: 1080,
      close: close11,
    } as unknown as globalThis.VideoFrame);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(closePreRoll).toHaveBeenCalledOnce();
    expect(close10).toHaveBeenCalledOnce();
    expect(close11).toHaveBeenCalledOnce();
    expect(createdBitmaps).toHaveBeenCalledTimes(2);
    expect(emitted.map((f) => [f.sequenceId, f.timestampUs, f.last])).toEqual([
      [10, 200_000, true],
      [11, 220_000, false],
    ]);

    // After flush, non-keyframe is ignored until a keyframe (or reset+keyframe) arrives.
    decoder.feed({
      sequenceId: 12,
      timestampUs: 240_000,
      keyframe: false,
      last: false,
      reset: false,
      flush: false,
      data: new Uint8Array([4]),
    });
    decoder.feed({
      sequenceId: 20,
      timestampUs: 400_000,
      keyframe: true,
      last: false,
      reset: true,
      flush: false,
      data: new Uint8Array([5]),
    });
    expect(decodedTimestamps).toEqual([0, 11, 10, 20]);
    expect(calls).toContain("flush");
    expect(calls).toContain("reset");
    expect(errors).toEqual([]);

    decoder.close();
  });

  it("holds decoded lookahead frames and delivers them when the window advances", async () => {
    let outputCb: ((vf: globalThis.VideoFrame) => void) | undefined;

    class FakeEncodedVideoChunk {
      constructor(public readonly init: EncodedVideoChunkInit) {}
    }
    class FakeVideoDecoder {
      state: CodecState = "unconfigured";
      constructor(init: VideoDecoderInit) {
        outputCb = init.output;
      }
      configure(): void {
        this.state = "configured";
      }
      decode(): void {}
      reset(): void {}
      async flush(): Promise<void> {}
      close(): void {
        this.state = "closed";
      }
    }

    const bitmapCloses: Array<ReturnType<typeof vi.fn>> = [];
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        const close = vi.fn();
        bitmapCloses.push(close);
        return { close } as unknown as ImageBitmap;
      }),
    );

    const emitted: ProtocolVideoFrame[] = [];
    const decoder = new EncodedDecoder(
      {
        codec: "avc1.64002a",
        description_b64: "AQ==",
        coded_width: 640,
        coded_height: 360,
        has_b_frames: 2,
      },
      (frame) => emitted.push(frame),
      () => {},
    );

    // Window ends at frame 2; lookahead frame 3 is decoded early as a B-frame reference.
    decoder.want({ playhead: 0, ahead: 2, behind: 0 });
    decoder.feed({
      sequenceId: 0,
      timestampUs: 0,
      keyframe: true,
      last: false,
      reset: false,
      flush: false,
      data: new Uint8Array([1]),
    });
    decoder.feed({
      sequenceId: 3,
      timestampUs: 60_000,
      keyframe: false,
      last: false,
      reset: false,
      flush: false,
      data: new Uint8Array([2]),
    });

    outputCb?.({
      timestamp: 3,
      displayWidth: 640,
      displayHeight: 360,
      codedWidth: 640,
      codedHeight: 360,
      close: vi.fn(),
    } as unknown as globalThis.VideoFrame);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(emitted).toEqual([]);
    expect(bitmapCloses[0]).not.toHaveBeenCalled();

    // Advancing the window to include frame 3 immediately delivers the held lookahead frame.
    decoder.want({ playhead: 1, ahead: 2, behind: 0 });
    expect(emitted.map((f) => [f.sequenceId, f.timestampUs])).toEqual([[3, 60_000]]);

    decoder.close();
  });
});
