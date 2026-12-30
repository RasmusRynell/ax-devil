// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { builtIn } from "../present/canonical/render";
import { fullSample } from "../present/fixtures";
import { compileCatalogDocument, compileFilter } from "../present";
import { TextAtlas } from "../overlay/atlas";
import { AtlasText } from "../overlay/atlasText";
import type { CompiledFilter, SampleView } from "../present";
import { FakeText } from "../present/text/fakeSource";
import type { LaneFrame } from "../lanes/contract";
import { awaitingMasks, maskWindow } from "./differenceMasks";
import { DEFAULT_DIFFERENCES } from "../lanes/LaneMenuDiff";
import { describeRow, LaneLayouts, type PlacedLane } from "./laneLayouts";

// No page here: the shell's bridge is a field of a stand-in window.
const page: { axDevilWindow?: { zoomFactor: () => number } } = {};
beforeEach(() => vi.stubGlobal("window", page));
afterEach(() => {
  delete page.axDevilWindow;
  vi.unstubAllGlobals();
});

const frameOf = (sample: SampleView, overrides: Partial<LaneFrame> = {}): LaneFrame => ({
  source: 0,
  dataRevision: 1,
  sample: 0,
  columns: sample,
  catalog: builtIn("standard"),
  styleRevision: 0,
  classMask: { enabled: new Uint32Array(sample.maskWords), options: 0 },
  filter: null,
  hidden: 0,
  theme: null,
  opacity: 1,
  ...overrides,
});

describe("lane layouts", () => {
  it("hides matched rows from picks only for the displayed sample pair and data revisions", () => {
    const layouts = new LaneLayouts(new FakeText());
    const box = [0, 0, 0.5, 0.5] as const;
    const person = { class: "person", box };
    const a = frameOf(
      fullSample([
        { ...person, id: "1" },
        { ...person, id: "2" },
      ]),
    );
    const b = frameOf(
      fullSample([
        { id: "1", class: "car", box },
        { ...person, id: "99" },
      ]),
    );
    const waiting = awaitingMasks({ a: 0, b: 1, options: DEFAULT_DIFFERENCES });
    expect(waiting([a, b])).toEqual([undefined, undefined]);
    expect(waiting([a, undefined])[0]).toBe(a);
    const masks = maskWindow(0, 1, {
      kind: "Differences",
      start: 410,
      end: 425,
      data: 1,
      peer_data: 1,
      peer_policy: 1,
      runs: [],
      masks: [
        [0, 0, [1, 0], [0, 1]],
        [0, 1, [1, 1], [1, 1]],
      ],
    });
    const draw = (peer?: LaneFrame) =>
      layouts.layOut(
        masks.filter([a, peer]).map((frame, lane) => ({
          frame,
          lane,
          view: { width: 640, height: 480, dpr: 1 },
        })),
      );
    draw(b);
    expect(layouts.find(0, "1")).toBeNull();
    expect(layouts.find(0, "2")).not.toBeNull();
    expect(layouts.find(1, "1")).not.toBeNull();
    expect(layouts.find(1, "99")).toBeNull();
    draw({ ...b, sample: 1 });
    expect(layouts.pick(0, 0.25, 0.25)).toBeNull();
    draw({ ...b, dataRevision: 2 });
    expect(layouts.find(0, "1")).not.toBeNull();
    draw({ ...b, sample: 2 });
    expect(layouts.find(0, "1")).not.toBeNull();
    draw();
    expect(layouts.pick(0, 0.25, 0.25)).not.toBeNull();
  });

  it("recovers missing letters when another lane disappears or a shorter label fits", () => {
    // Four 6x9 glyphs on each of three shelves, with a pixel between glyphs.
    const atlas = new TextAtlas(
      {
        metrics: () => ({ ascent: 10, descent: 0, capHeight: 10, lineHeight: 10 }),
        measure: () => ({ advance: 6, left: 0, top: -7, right: 6, bottom: 2 }),
        draw: () => undefined,
        read: () => new Uint8Array(),
        clear: () => undefined,
      },
      32,
    );
    const place = [{ at: "top-left", anchor: "top-left" }];
    const marks = [{ mark: "text", text: "id", color: "#ffffff", size: "10px", place }];
    const result = compileCatalogDocument({
      schema: 4,
      name: "IDs",
      description: "IDs",
      layers: [{ marks }],
    });
    if (!result.ok) throw new Error(result.diagnostics[0].message);
    const label = (lane: number, id: string): PlacedLane => ({
      lane,
      frame: frameOf(fullSample([{ id, box: [0, 0, 1, 1] }]), { catalog: result.catalog }),
      view: { width: 100, height: 100, dpr: 1 },
    });
    const layouts = new LaneLayouts(new AtlasText(atlas));
    const glyphs = (...lanes: PlacedLane[]) =>
      layouts.layOut(lanes).map((drawing) => drawing?.quads.quads.count);
    const first = label(0, "x");
    const second = label(1, "abcdefghijkl");
    expect(glyphs(first)).toEqual([1]);
    // The second lane takes the whole new page, invalidating the first lane's old glyph.
    expect(glyphs(first, second)).toEqual([0, 12]);
    const generation = atlas.generation;
    expect(glyphs(first, second)).toEqual([0, 12]);
    expect(atlas.generation).toBe(generation);
    expect(glyphs(first, label(2, "y"))).toEqual([1, 1]);
    expect(glyphs(first, second)).toEqual([0, 12]);
    expect(glyphs(first, { ...second, frame: undefined })).toEqual([1, undefined]);
    expect(glyphs(label(0, "abcdefghijklm"))).toEqual([12]);
    expect(glyphs(label(0, "m"))).toEqual([1]);
  });

  it("keeps a six-pixel outline the same size on screen as page zoom changes", () => {
    const marks = [{ mark: "box", stroke: "#ffffff", width: "6px" }];
    const result = compileCatalogDocument({
      schema: 4,
      name: "Boxes",
      description: "Boxes",
      layers: [{ marks }],
    });
    if (!result.ok) throw new Error(result.diagnostics[0].message);
    const placed = {
      lane: 0,
      frame: frameOf(fullSample([{ id: "a", box: [0.2, 0.2, 0.8, 0.8] }]), {
        catalog: result.catalog,
      }),
      view: { width: 100, height: 100, dpr: 1 },
    };
    const layouts = new LaneLayouts(new FakeText());
    // The sixth field in the box quad is its stroke in CSS pixels.
    const stroke = () => layouts.layOut([placed])[0]?.quads.quads.subarray()[5];
    expect(stroke()).toBe(6);
    let zoom = 1.5;
    page.axDevilWindow = { zoomFactor: () => zoom };
    expect(stroke()).toBe(4);
    zoom = 2;
    expect(stroke()).toBe(3);
  });

  describe("objects", () => {
    const sample = fullSample([
      { id: "t7", class: "car", score: 0.8234, confidence: 0.9, box: [0.1, 0.1, 0.5, 0.5] },
      { id: "t9", box: [0.6, 0.6, 0.9, 0.9] },
    ]);
    const place = (overrides: Partial<LaneFrame> = {}): PlacedLane => ({
      lane: 0,
      frame: frameOf(sample, overrides),
      view: { width: 1000, height: 500, dpr: 1 },
    });
    const filterOut = (expression: string): CompiledFilter => {
      const result = compileFilter(expression);
      if (!result.ok) throw new Error("the filter does not compile");
      return result.filter;
    };

    it("picks and finds a row of the lane's last sample, also with every feature hidden", () => {
      const layouts = new LaneLayouts(new FakeText());
      layouts.layOut([place({ hidden: 0xffff })]);
      expect(layouts.pick(0, 0.3, 0.3)?.row).toBe(0);
      expect(layouts.pick(0, 0.55, 0.3)).toBeNull();
      expect(layouts.find(0, "t9")?.row).toBe(1);
      expect(layouts.find(0, "t1")).toBeNull();
      expect(layouts.pick(1, 0.3, 0.3)).toBeNull();
    });

    it("does not pick or find what the filter dropped", () => {
      const layouts = new LaneLayouts(new FakeText());
      layouts.layOut([place({ filter: filterOut("score > 0.5") })]);
      expect(layouts.pick(0, 0.3, 0.3)?.row).toBe(0);
      expect(layouts.find(0, "t9")).toBeNull();
      layouts.layOut([place({ filter: filterOut("score > 2") })]);
      expect(layouts.pick(0, 0.3, 0.3)).toBeNull();
      expect(layouts.find(0, "t7")).toBeNull();
    });

    it("describes a row as the id and class, then the facts the decoder gave, as the reference does", () => {
      expect(describeRow(sample, 0)).toMatchObject({
        entity: "t7",
        label: "t7 car",
        detail: "score 0.82 · confidence 0.90",
        category: 5,
      });
      expect(describeRow(sample, 1)).toMatchObject({
        label: "t9 unknown",
        detail: "",
        category: 7,
      });
    });

    it("says speed after the other facts and rounds ties to even, as the reference prints them", () => {
      const rows = fullSample([
        { id: "a", score: 0.125, confidence: 0.9, speed: 0.25 },
        { id: "b", speed: 2.5 },
      ]);
      expect(describeRow(rows, 0).detail).toBe("score 0.12 · confidence 0.90 · speed 0.2");
      expect(describeRow(rows, 1).detail).toBe("speed 2.5");
    });
  });
});
