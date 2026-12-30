import { describe, expect, it } from "vite-plus/test";
import { TextAtlas } from "./atlas";
import { OverlayPainter, type LaneDrawing } from "./painter";
import { LaneQuads } from "../present";

/**
 * A context that accepts every call and records it, with the capabilities switched on and the framebuffer bound at
 * the end. Calls named in `throws` throw, and creations named in `nothing` answer null, as under resource pressure.
 */
function recordingContext() {
  const calls: [string, ...unknown[]][] = [];
  const throws = new Set<string>();
  const nothing = new Set<string>();
  const enabled = new Set<unknown>();
  const bound: { framebuffer: unknown } = { framebuffer: null };
  // Each constant is its own number, so a flag is told from another by value.
  const constants = new Map<string, number>();
  const constant = (name: string) => {
    if (!constants.has(name)) constants.set(name, constants.size + 1);
    return constants.get(name);
  };
  const gl = new Proxy(
    { drawingBufferWidth: 100, drawingBufferHeight: 100 },
    {
      get(target, name: string) {
        if (name in target) return target[name as keyof typeof target];
        if (name === name.toUpperCase()) return constant(name);
        return (...args: unknown[]) => {
          calls.push([name, ...args]);
          if (nothing.has(name)) return null;
          if (throws.has(name)) throw new Error(`${name} failed`);
          if (name === "enable") enabled.add(args[0]);
          if (name === "disable") enabled.delete(args[0]);
          if (name === "bindFramebuffer") bound.framebuffer = args[1];
          if (name === "checkFramebufferStatus") return constant("FRAMEBUFFER_COMPLETE");
          return name.startsWith("get") ? true : {};
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  return { gl, calls, throws, nothing, enabled, bound };
}

const quad = new LaneQuads();
quad.quads.rect(0, 0, 10, 10, 0, 0xffffffff);
const mask = (lane: LaneQuads) =>
  lane.fills.add(new Float32Array([0, 0, 1, 1, 0, 1, 1, 0]), 0, 4, 100, 100, 0x80008000);
const polygon = new LaneQuads();
mask(polygon);
const drawn = (quads: LaneQuads): LaneDrawing => ({
  lane: 0,
  version: 1,
  view: { width: 100, height: 100, dpr: 1 },
  opacity: 0.5,
  quads,
});
const cell = { x: 0, y: 0, width: 100, height: 100 };

describe("OverlayPainter", () => {
  it("batches overlapping triangles without sharing a stencil or crossing a mask or layer", () => {
    const { gl, calls } = recordingContext();
    const painter = new OverlayPainter(gl);
    const lane = new LaneQuads();
    const triangle = new Float32Array([0, 0, 1, 0, 0, 1]);
    const add = () => lane.fills.add(triangle, 0, 3, 100, 100, 0x80800000);
    add();
    add();
    mask(lane);
    add();
    lane.endLayer(0);
    add();
    painter.draw({ ...drawn(lane), opacity: 1 }, cell, cell);
    const draws = calls.filter(([name]) => name.startsWith("drawArrays"));
    expect(draws.map((call) => call[4] ?? "mask")).toEqual([2, "mask", "mask", "mask", 1, 1]);
  });

  it.each([
    ["a shader cannot be made", "nothing", "createShader"],
    ["a framebuffer cannot be made", "nothing", "createFramebuffer"],
    ["the layer is not complete", "throws", "checkFramebufferStatus"],
  ] as const)("changes no state when the fade layer cannot be set up: %s", (_, kind, call) => {
    const context = recordingContext();
    const painter = new OverlayPainter(context.gl);
    context.calls.length = 0;
    context[kind].add(call);
    expect(() => painter.draw(drawn(quad), cell, cell)).toThrow();
    expect(context.enabled.size).toBe(0);
    expect(context.calls.map(([name]) => name)).not.toContain("viewport");
    expect(context.bound.framebuffer).toBeNull();
  });

  it.each([
    ["a quad", "drawArraysInstanced", quad],
    ["a polygon's stencil pass", "drawArrays", polygon],
  ] as const)(
    "leaves the canvas bound and the state off when drawing %s fails",
    (_, call, parts) => {
      const context = recordingContext();
      const painter = new OverlayPainter(context.gl);
      context.calls.length = 0;
      context.throws.add(call);
      expect(() => painter.draw(drawn(parts), cell, cell)).toThrow(`${call} failed`);
      // The layer was bound while the failure happened.
      expect(context.calls.filter(([name]) => name === "bindFramebuffer").length).toBeGreaterThan(
        1,
      );
      expect(context.bound.framebuffer).toBeNull();
      expect(context.enabled.size).toBe(0);
    },
  );

  it("restores the atlas texture binding on sync even when no new glyphs need uploading", () => {
    const context = recordingContext();
    const painter = new OverlayPainter(context.gl);
    const atlas = new TextAtlas(
      {
        metrics: () => ({ ascent: 8, descent: 2, capHeight: 7, lineHeight: 10 }),
        measure: () => ({ advance: 5, left: 0, top: -8, right: 5, bottom: 2 }),
        draw: () => {},
        read: (_x, _y, w, h) => new Uint8Array(w * h),
        clear: () => {},
      },
      64,
    );
    painter.sync(atlas);
    const page = context.calls.find(([name]) => name === "bindTexture")?.[2];
    expect(page).toBeDefined();
    context.calls.length = 0;

    painter.sync(atlas);
    expect(context.calls).toEqual([
      ["activeTexture", context.gl.TEXTURE0 + 3],
      ["bindTexture", context.gl.TEXTURE_2D, page],
    ]);
  });
});
