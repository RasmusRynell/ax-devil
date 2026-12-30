import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, render, screen } from "@testing-library/react";
import { FakeSettings } from "../client/fakeSettings";
import { READY } from "../inspect/fakeFileAnswer";
import { scenario } from "../session/fakeScenario";
import { hiddenOf } from "../viewer/hidden";
import { setup } from "./fakePlayback";
import { LaneGrid } from "./LaneGrid";
import { columnsFor, layoutLanes } from "./laneCells";
import { VideoCanvas } from "./VideoCanvas";

// Inspect the geometry passed to WebGL without drawing.
vi.mock("./VideoCanvas", () => ({ VideoCanvas: vi.fn(() => null) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lane grid math", () => {
  it("puts one or two lanes side by side and more in the smallest square that holds them", () => {
    expect([0, 1, 2, 3, 4, 5, 9, 10].map(columnsFor)).toEqual([0, 1, 2, 2, 2, 3, 3, 4]);
  });

  it("spans the whole area with whole pixels and a gap of exactly the gutter between neighbours", () => {
    const [a, b, c, d] = layoutLanes([0, 1, 2, 3], 101, 51, 2).map(({ rect }) => rect);
    for (const rect of [a, b, c, d])
      for (const edge of [rect.x, rect.y, rect.width, rect.height])
        expect(Number.isInteger(edge)).toBe(true);
    expect([a.x, a.y, c.x, b.y]).toEqual([0, 0, 0, 0]);
    expect([b.x + b.width, d.x + d.width, c.y + c.height, d.y + d.height]).toEqual([
      101, 101, 51, 51,
    ]);
    expect([b.x - (a.x + a.width), d.x - (c.x + c.width)]).toEqual([2, 2]);
    expect([c.y - (a.y + a.height), d.y - (b.y + b.height)]).toEqual([2, 2]);
  });

  it("leaves no cell of negative size when the area is smaller than the gutters", () => {
    for (const rect of layoutLanes([0, 1, 2, 3], 0, 0, 2).map(({ rect }) => rect))
      expect(Math.min(rect.width, rect.height)).toBeGreaterThanOrEqual(0);
  });

  it("keeps the column widths in a short last row, and keeps lane indices", () => {
    const cells = layoutLanes([4, 7, 9, 2, 5], 308, 200, 4);
    expect(cells.map(({ lane }) => lane)).toEqual([4, 7, 9, 2, 5]);
    expect(cells.slice(3).map(({ rect }) => [rect.x, rect.width])).toEqual([
      [0, 100],
      [104, 100],
    ]);
  });

  it("chooses column count that maximizes fitted video area for the container and aspect ratio", () => {
    const columns = (width: number, height: number, aspect: number) =>
      new Set(layoutLanes([0, 1, 2], width, height, 2, aspect).map(({ rect }) => rect.x)).size;
    expect(columns(600, 900, 16 / 9)).toBe(1);
    expect(columns(1800, 360, 16 / 9)).toBe(3);
    // Avoid an empty fourth quadrant when the full row is within 15% of the best area.
    expect(columns(920, 482, 4 / 3)).toBe(3);
  });
});

it("uses one selector and gives the pictures the full height, then the remaining lane the full width", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: (entries: unknown[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: 800, height: 300 } }]);
      }
      disconnect() {}
    },
  );
  const tree = scenario("tree");
  const { stream, server } = await setup();
  server.open(10, [
    { label: "DPM", slot: "DPM", source: 0 },
    { label: "GT", slot: "GT", source: 1 },
  ]);
  server.status(0, READY);
  server.status(1, READY);
  const grid = (state: string) => (
    <FakeSettings>
      <LaneGrid
        stream={stream}
        view={stream.getSnapshot()}
        name="clip"
        title="GT"
        anchor="frame:i"
        entry={tree.ids["mot/A"]}
        hidden={hiddenOf(tree.doc(state).workspace.rows)}
      />
    </FakeSettings>
  );
  const cells = () => vi.mocked(VideoCanvas).mock.lastCall?.[0].cells;
  const { rerender } = render(grid("dpm-shown"));
  expect(screen.getAllByRole("button", { name: "Choose overlays" })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Select DPM", pressed: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Select GT", pressed: false })).toBeTruthy();
  expect(cells()).toEqual([
    { lane: 0, rect: { x: 0, y: 0, width: 399, height: 300 } },
    { lane: 1, rect: { x: 401, y: 0, width: 399, height: 300 } },
  ]);
  rerender(grid("initial"));
  // The only remaining lane shares its title with the viewer.
  expect(screen.queryByText("GT")).toBeNull();
  expect(screen.queryByText("DPM")).toBeNull();
  expect(cells()).toEqual([{ lane: 1, rect: { x: 0, y: 0, width: 800, height: 300 } }]);
  stream.close();
});
