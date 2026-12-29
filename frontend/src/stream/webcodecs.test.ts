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
  type EncodedPacket,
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

function playback() {
  let onOutput: VideoDecoderInit["output"];
  const codec = {
    configure: vi.fn(),
    decode: vi.fn<(chunk: EncodedVideoChunk) => void>(),
    reset: vi.fn(),
    flush: vi.fn(() => Promise.resolve()),
    close: vi.fn(),
  };
  vi.stubGlobal(
    "VideoDecoder",
    class {
      constructor(init: VideoDecoderInit) {
        onOutput = init.output;
        Object.assign(this, codec);
      }
    },
  );
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      constructor(init: EncodedVideoChunkInit) {
        Object.assign(this, init);
      }
    },
  );
  const releaseBitmap = vi.fn();
  const copy = vi.fn(() => Promise.resolve({ close: releaseBitmap }));
  vi.stubGlobal("createImageBitmap", copy);

  const frames: ProtocolVideoFrame[] = [];
  const fallback = vi.fn();
  const decoder = new EncodedDecoder(
    {
      codec: "avc1.64002a",
      description_b64: "AQ==",
      coded_width: 640,
      coded_height: 360,
      has_b_frames: 2,
    },
    (frame) => frames.push(frame),
    fallback,
  );
  function feed(sequenceId: number, flags: Partial<EncodedPacket> = {}) {
    decoder.feed({
      sequenceId,
      timestampUs: sequenceId * 20_000,
      keyframe: sequenceId === 0,
      last: false,
      reset: false,
      flush: false,
      data: new Uint8Array([1]),
      ...flags,
    });
  }
  const releaseFrame = vi.fn();
  function output(timestamp: number) {
    onOutput({
      timestamp,
      displayWidth: 640,
      displayHeight: 360,
      close: releaseFrame,
    } as unknown as globalThis.VideoFrame);
  }
  return { decoder, codec, feed, output, frames, fallback, copy, releaseFrame, releaseBitmap };
}

describe("EncodedDecoder", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("skips pre-roll copies and delivers B-frame references when the window reaches them", async () => {
    const { decoder, codec, feed, output, frames, fallback, copy, releaseFrame } = playback();
    decoder.want({ playhead: 10, ahead: 0, behind: 0 });
    feed(0);
    feed(11);
    feed(10, { last: true, flush: true });
    feed(12); // A delta after flush cannot be decoded until the next keyframe.
    expect(codec.decode.mock.calls.map(([chunk]) => chunk.timestamp)).toEqual([0, 11, 10]);
    expect(codec.flush).toHaveBeenCalledOnce();

    output(0);
    output(10);
    output(11);
    expect(releaseFrame).toHaveBeenCalledTimes(3);
    expect(copy).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(frames.map((frame) => frame.sequenceId)).toEqual([10]);

    decoder.want({ playhead: 11, ahead: 0, behind: 0 });
    expect(frames.map((frame) => [frame.sequenceId, frame.timestampUs, frame.last])).toEqual([
      [10, 200_000, true],
      [11, 220_000, false],
    ]);
    expect(fallback).not.toHaveBeenCalled();
    decoder.close();
  });

  it("preserves metadata when an open GOP replays its reference while a flush drains", async () => {
    const { decoder, feed, output, frames, fallback, releaseBitmap } = playback();
    decoder.want({ playhead: 11, ahead: 0, behind: 0 });
    feed(12, { keyframe: true, flush: true });
    feed(12, { keyframe: true });
    output(12);
    output(12);
    await Promise.resolve();
    decoder.want({ playhead: 12, ahead: 0, behind: 0 });
    expect(frames).toMatchObject([{ sequenceId: 12, timestampUs: 240_000, keyframe: true }]);
    expect(releaseBitmap).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    decoder.close();
  });

  it("discards a late bitmap and a cancelled flush after a seek to the same frame", async () => {
    const { decoder, codec, feed, output, frames, fallback, releaseBitmap } = playback();
    codec.flush.mockRejectedValueOnce(new DOMException("Reset", "AbortError"));
    feed(0, { flush: true });
    output(0);
    feed(0, { reset: true });
    output(0);
    await Promise.resolve();
    expect(codec.reset).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(1);
    expect(releaseBitmap).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
    decoder.close();
  });

  it("falls back once when the decoder stops consuming packets", () => {
    const { codec, feed, fallback } = playback();
    for (let i = 0; i < 2048; i++) feed(i);
    expect(codec.decode.mock.calls.length).toBeGreaterThanOrEqual(64);
    expect(codec.decode.mock.calls.length).toBeLessThan(2048);
    expect(codec.close).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("bounds unfinished copies across seeks and releases every late result on fallback", async () => {
    const { feed, output, frames, copy, fallback, releaseFrame, releaseBitmap } = playback();
    for (let i = 0; i < 128; i++) {
      const seek = i % 4 === 0;
      feed(i, { reset: seek, keyframe: seek });
      output(i);
    }
    expect(releaseFrame).toHaveBeenCalledTimes(128);
    expect(copy.mock.calls.length).toBeLessThan(128);
    expect(fallback).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(releaseBitmap).toHaveBeenCalledTimes(copy.mock.calls.length);
    expect(frames).toEqual([]);
  });

  it("releases the hardware surface even if bitmap creation throws before returning a promise", () => {
    const { codec, feed, output, copy, fallback, releaseFrame } = playback();
    copy.mockImplementationOnce(() => {
      throw new DOMException("Copy failed", "InvalidStateError");
    });
    feed(0);
    output(0);
    expect(releaseFrame).toHaveBeenCalledOnce();
    expect(codec.close).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("releases held references when a later decode throws synchronously", async () => {
    const { decoder, codec, feed, output, fallback, releaseBitmap } = playback();
    decoder.want({ playhead: 0, ahead: 0, behind: 0 });
    feed(0);
    feed(3);
    output(3);
    await Promise.resolve();
    codec.decode.mockImplementationOnce(() => {
      throw new DOMException("Invalid chunk", "DataError");
    });
    feed(1);
    expect(releaseBitmap).toHaveBeenCalledOnce();
    expect(codec.close).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("falls back instead of attaching an invented timestamp to an unmatched output", async () => {
    const { feed, output, frames, fallback, releaseFrame } = playback();
    feed(0);
    output(7);
    await Promise.resolve();
    expect(releaseFrame).toHaveBeenCalledOnce();
    expect(frames).toEqual([]);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("falls back if a successful flush silently lost a requested frame", async () => {
    const { feed, fallback } = playback();
    feed(0, { flush: true });
    await Promise.resolve();
    expect(fallback).toHaveBeenCalledOnce();
  });
});
