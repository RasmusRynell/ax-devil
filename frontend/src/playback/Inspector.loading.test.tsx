import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LOADING_DELAY_MS } from "../kit/delayedLoading";
import type { InspectionView, Summary } from "../lanes/contract";
import { LANE_SETTINGS } from "../lanes/fakeOpened";
import { FRESH_MEMORY } from "../inspect/fields";
import { FileScope } from "../inspect/fileScope";
import { Inspector, type Reach } from "./Inspector";
import { LaneSet } from "../lanes/lanes";
import type { FieldWire, LaneStatusWire } from "../stream/protocol";

const SELECTION = { lane: 0, source: 0, entity: "7" };
const SUMMARY: Summary = {
  entity: "7",
  className: "car",
  score: 0.8123,
  confidence: null,
  motion: "moving",
};
const FIELDS: readonly FieldWire[] = [
  { group: "classification", path: ["class"], value: { kind: "text", value: "car" } },
];
const READY: Extract<LaneStatusWire, { status: "Ready" }> = {
  status: "Ready",
  bases: ["Frame"],
  default_basis: "Frame",
  filter: [],
  warnings: [],
  samples: 1000,
  data_revision: 1,
  alignment: null,
  mean_sample_bytes: 100,
  ingest: { state: "Complete" },
};

function makeReach(): Reach {
  const lanes = new LaneSet();
  lanes.open([{ label: "DPM", slot: "DPM", source: 0 }], LANE_SETTINGS);
  lanes.setStatus(0, READY);
  const files = new FileScope(
    lanes,
    () => {},
    () => () => {},
  );
  return { source: files, frame: 0, frames: 100, timeOf: (f) => f * 40_000 };
}

type Shown = Exclude<InspectionView, { state: "none" }>;

function Viewer({ inspection, reach }: { inspection: Shown; reach: Reach }) {
  const [memory, onMemory] = useState(FRESH_MEMORY);
  return (
    <Inspector
      inspection={inspection}
      memory={memory}
      onMemory={onMemory}
      reach={reach}
      onEvent={() => {}}
    />
  );
}

const ready = (
  fields: readonly FieldWire[],
  state: "loading" | "ready" = "ready",
): Extract<InspectionView, { fields: readonly FieldWire[] }> => ({
  state,
  selection: SELECTION,
  summary: SUMMARY,
  fields,
  truncated: false,
});

describe("inspector loading transitions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps the previous frame's fields mounted during fast frame changes, and drops them if slow or switched", () => {
    const reach = makeReach();
    const view = render(<Viewer inspection={ready(FIELDS)} reach={reach} />);
    expect(screen.getByText("score 0.81")).toBeTruthy();
    expect(screen.getByRole("list")).toBeTruthy();

    // Next frame loads for the same object: rows stay mounted and Loading… does not flash.
    view.rerender(<Viewer inspection={ready([], "loading")} reach={reach} />);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("list")).toBeTruthy();

    // Fast reply updates in place.
    view.rerender(
      <Viewer
        inspection={{ ...ready(FIELDS), summary: { ...SUMMARY, score: 0.92 } }}
        reach={reach}
      />,
    );
    expect(screen.getByText("score 0.92")).toBeTruthy();

    // Slow reply past the grace window drops stale rows and shows Loading….
    view.rerender(<Viewer inspection={ready([], "loading")} reach={reach} />);
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS);
    });
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();

    // Switching to another object never shows the previous object's fields.
    view.rerender(<Viewer inspection={ready(FIELDS)} reach={reach} />);
    view.rerender(
      <Viewer
        inspection={{
          ...ready([], "loading"),
          selection: { ...SELECTION, entity: "99" },
          summary: { ...SUMMARY, className: "human" },
        }}
        reach={reach}
      />,
    );
    expect(screen.getByText("human")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("holds resolved pin values across fast frame steps and shows Loading… only when slow", () => {
    const reach = makeReach();
    const view = render(
      <Viewer inspection={{ ...ready(FIELDS), pins: [FIELDS[0]] }} reach={reach} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pin class" }));
    expect(screen.queryByText("Loading…")).toBeNull();

    // Next frame arrives before pin continuation: previous pin value stays without flashing Loading….
    view.rerender(<Viewer inspection={{ ...ready(FIELDS), pins: [undefined] }} reach={reach} />);
    expect(screen.queryByText("Loading…")).toBeNull();

    // If pins stay pending past the delay, Loading… appears.
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS);
    });
    expect(screen.getByText("Loading…")).toBeTruthy();
  });
});
