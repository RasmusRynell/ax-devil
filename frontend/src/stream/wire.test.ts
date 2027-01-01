// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
import type { JpegFrame, ServerMessage, VideoFrame } from "./protocol";
import { Inbox, type Incoming, type Received } from "./wire";

const jpeg = (sequenceId: number): Received => ({
  type: "jpeg",
  frame: { sequenceId } as JpegFrame,
});
const live: Received = { type: "message", message: { type: "LiveOpened" } as ServerMessage };

/** An inbox whose decodes finish only when the test says so, and what it handed on, as frame numbers and types. */
function inbox() {
  const decoding: Array<() => void> = [];
  const delivered: Array<number | string> = [];
  const released: number[] = [];
  const box = new Inbox(
    (received) => {
      if (received.type !== "jpeg") throw new Error("expected a JPEG");
      const { sequenceId } = received.frame;
      const frame = {
        sequenceId,
        bitmap: { close: () => void released.push(sequenceId) },
      } as VideoFrame;
      return new Promise<Incoming>((done) =>
        decoding.push(() => done({ type: "envelope", envelope: { kind: "frame", frame } })),
      );
    },
    (incoming) =>
      delivered.push(
        incoming.type === "envelope" && incoming.envelope.kind === "frame"
          ? incoming.envelope.frame.sequenceId
          : incoming.type,
      ),
  );
  const drain = async () => {
    while (decoding.length > 0) {
      for (const finish of decoding.splice(0)) finish();
      await Promise.resolve();
    }
  };
  return { box, decoding, delivered, released, drain };
}

describe("Inbox", () => {
  it("delivers non-JPEG messages immediately without waiting behind JPEG decodes, and decodes offline frames with bounded concurrency", async () => {
    const { box, decoding, delivered, drain } = inbox();
    for (let id = 1; id <= 6; id++) box.push(jpeg(id));
    box.push({ type: "malformed", reason: "x" });
    expect(delivered).toEqual(["malformed"]);
    expect(decoding.length).toBeGreaterThan(1);
    expect(decoding.length).toBeLessThan(6);
    await drain();
    expect(delivered).toEqual(["malformed", 1, 2, 3, 4, 5, 6]);
  });

  it("keeps only a live stream's newest waiting frame while a decode is slow", async () => {
    const { box, delivered, drain } = inbox();
    box.push(live);
    for (let id = 1; id <= 200; id++) box.push(jpeg(id));
    await drain();
    expect(delivered).toEqual(["message", 1, 200]);
  });

  it("drops the offline frames outside the newest Want's window, including in-flight decodes", async () => {
    const { box, delivered, drain } = inbox();
    box.want({ playhead: 0, ahead: 5, behind: 0 });
    for (let id = 0; id <= 5; id++) box.push(jpeg(id));
    box.want({ playhead: 100, ahead: 2, behind: 1 });
    box.push(jpeg(4));
    for (let id = 99; id <= 102; id++) box.push(jpeg(id));
    await drain();
    expect(delivered).toEqual([99, 100, 101, 102]);
  });

  it("delivers close immediately and drops queued and in-flight JPEG frames after close", async () => {
    const { box, decoding, delivered, released, drain } = inbox();
    const ids = [1, 2, 3, 4, 5, 6];
    for (const id of ids) box.push(jpeg(id));
    const inFlight = ids.slice(0, decoding.length);
    expect(inFlight.length).toBeLessThan(ids.length);
    box.push({ type: "closed", code: 1006 });
    expect(delivered).toEqual(["closed"]);
    await drain();
    expect(released).toEqual(inFlight);
    expect(delivered).toEqual(["closed"]);
  });
});
