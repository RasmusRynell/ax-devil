// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
import { FrameBuffer, windowSize } from "./FrameBuffer";

const frame = (byteLength: number) => ({ byteLength });
const held = (buffer: FrameBuffer<{ byteLength: number }>, count: number) =>
  Array.from({ length: count }, (_, id) => id).filter((id) => buffer.has(id));

describe("window size", () => {
  it.each([
    { budget: 1000, frame: 300, size: 3 },
    { budget: 900, frame: 300, size: 3 },
    { budget: 100, frame: 300, size: 1 },
  ])(
    "is $size frames for a $budget byte budget of $frame byte frames",
    ({ budget, frame, size }) => {
      expect(windowSize(budget, frame)).toBe(size);
    },
  );
});

describe("frame buffer", () => {
  it("keeps exactly the frames inside the reported window, within the byte budget", () => {
    const buffer = new FrameBuffer<{ byteLength: number }>(500, 20);
    expect(buffer.add(5, frame(100))).toBe(false);
    buffer.setWindow({ playhead: 5, ahead: 3, behind: 1 });
    for (let id = 0; id < 20; id++) buffer.add(id, frame(100));
    expect(held(buffer, 20)).toEqual([4, 5, 6, 7, 8]);
    buffer.setWindow({ playhead: 8, ahead: 1, behind: 3 });
    expect(held(buffer, 20)).toEqual([5, 6, 7, 8]);
    expect(buffer.add(9, frame(100))).toBe(true);

    // A frame that left the window and comes back must be sent again.
    buffer.setWindow({ playhead: 0, ahead: 3, behind: 0 });
    expect(held(buffer, 20)).toEqual([]);
  });

  it("finds the newest held frame within both bounds", () => {
    const buffer = new FrameBuffer<{ byteLength: number }>(500, 20);
    buffer.setWindow({ playhead: 5, ahead: 3, behind: 3 });
    [3, 4, 6].forEach((id) => buffer.add(id, frame(100)));
    expect(buffer.newestPresentable(7, 0)).toBe(6);
    expect(buffer.newestPresentable(5, 4)).toBe(4);
    expect(buffer.newestPresentable(7, 7)).toBeUndefined();
  });

  it("releases rejected, replaced and evicted frames exactly once", () => {
    const released: string[] = [];
    const buffer = new FrameBuffer<{ byteLength: number; name: string }>(250, 3, (f) =>
      released.push(f.name),
    );
    const add = (id: number, name: string) => buffer.add(id, { byteLength: 100, name });
    buffer.setWindow({ playhead: 1, ahead: 10, behind: 10 });
    expect(add(3, "past end")).toBe(false);
    expect(add(0, "old")).toBe(true);
    expect(add(1, "first")).toBe(true);
    expect(add(2, "over budget")).toBe(false);
    expect(add(1, "replacement")).toBe(true);
    buffer.setWindow({ playhead: 1, ahead: 0, behind: 0 });
    expect(released.splice(0).sort()).toEqual(["first", "old", "over budget", "past end"]);
    buffer.clear();
    expect(released).toEqual(["replacement"]);
  });

  it("holds a frame larger than the budget when it is the only one", () => {
    const buffer = new FrameBuffer<{ byteLength: number }>(50, 3);
    buffer.setWindow({ playhead: 1, ahead: 1, behind: 0 });
    expect(buffer.add(1, frame(100))).toBe(true);
    expect(buffer.add(2, frame(100))).toBe(false);
    expect(held(buffer, 3)).toEqual([1]);
  });
});
