import { describe, expect, it } from "vite-plus/test";
import { OverlayPainter, type LaneDrawing } from "./painter";
import { LaneQuads } from "../present";

/** Simulate allocation and draw failures and observe the state left for the next lane. */
function recordingContext() {
  const state = {
    failure: "",
    enabled: new Set<unknown>(),
    framebuffer: null as unknown,
    writes: [true, true, true, true],
    targets: new Set<unknown>(),
  };
  const gl = new Proxy(
    { drawingBufferWidth: 100, drawingBufferHeight: 100 },
    {
      get(target, name: string) {
        if (name in target) return target[name as keyof typeof target];
        if (name === name.toUpperCase()) return name;
        return (...args: unknown[]) => {
          if (name === "checkFramebufferStatus")
            return state.failure === name
              ? "FRAMEBUFFER_INCOMPLETE_ATTACHMENT"
              : "FRAMEBUFFER_COMPLETE";
          if (name === state.failure) {
            if (name.startsWith("create")) return null;
            throw new Error(`${name} failed`);
          }
          if (["createTexture", "createRenderbuffer", "createFramebuffer"].includes(name)) {
            const resource = {};
            state.targets.add(resource);
            return resource;
          }
          if (name.startsWith("delete")) state.targets.delete(args[0]);
          if (name === "enable") state.enabled.add(args[0]);
          if (name === "disable") state.enabled.delete(args[0]);
          if (name === "bindFramebuffer") state.framebuffer = args[1];
          if (name === "colorMask") state.writes = args.map(Boolean);
          return name.startsWith("get") ? true : {};
        };
      },
    },
  ) as unknown as WebGL2RenderingContext;
  return { gl, state };
}

const quad = new LaneQuads();
quad.quads.rect(0, 0, 10, 10, 0, 0xffffffff);
const polygon = new LaneQuads();
polygon.fills.add(new Float32Array([0, 0, 1, 1, 0, 1, 1, 0]), 0, 4, 100, 100, 0x80008000);
const drawn = (quads: LaneQuads): LaneDrawing => ({
  lane: 0,
  version: 1,
  view: { width: 100, height: 100, dpr: 1 },
  opacity: 0.5,
  quads,
});
const cell = { x: 0, y: 0, width: 100, height: 100 };

describe("OverlayPainter", () => {
  it.each(["createShader", "createFramebuffer", "checkFramebufferStatus"])(
    "releases the failed fade target and restores the canvas after %s fails",
    (call) => {
      const { gl, state } = recordingContext();
      const painter = new OverlayPainter(gl);
      state.failure = call;
      expect(() => painter.draw(drawn(quad), cell, cell)).toThrow();
      expect(state.targets.size).toBe(0);
      expect(state.enabled.size).toBe(0);
      expect(state.framebuffer).toBeNull();
    },
  );

  it.each([
    ["a quad", "drawArraysInstanced", quad],
    ["a polygon's stencil pass", "drawArrays", polygon],
  ] as const)(
    "leaves the canvas bound and the state off when drawing %s fails",
    (_, call, parts) => {
      const { gl, state } = recordingContext();
      const painter = new OverlayPainter(gl);
      state.failure = call;
      expect(() => painter.draw(drawn(parts), cell, cell)).toThrow(`${call} failed`);
      expect(state.framebuffer).toBeNull();
      expect(state.writes).toEqual([true, true, true, true]);
      expect(state.enabled.size).toBe(0);
    },
  );
});
