import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CLASS, frame, SELECTION, setup } from "../inspect/inspectionTestRig";
import type { InspectionView, Summary } from "../lanes/contract";
import { found, READY } from "../inspect/fakeFileAnswer";
import { LANE_SETTINGS } from "../lanes/fakeOpened";
import { fieldKey, FRESH_MEMORY } from "../inspect/fields";
import { FileScope } from "../inspect/fileScope";
import { Inspector, type Reach } from "./Inspector";
import { LaneSet } from "../lanes/lanes";
import type { ClientMessage, FieldWire } from "../stream/protocol";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SUMMARY: Summary = {
  entity: "7",
  className: "car",
  score: 0.8123,
  confidence: null,
  motion: "moving",
};
const FIELDS: FieldWire[] = [
  CLASS,
  {
    group: "debug",
    origin: "source",
    path: ["debug", "frame"],
    value: { kind: "int", value: "12" },
  },
  { group: "debug", origin: "decoder", path: ["flags", "0"], value: { kind: "bool", value: true } },
  { group: "raw", path: ["end_reason"], value: { kind: "null" } },
  { group: "images", path: ["0", "data"], value: { kind: "text", value: "3 bytes" } },
];

type Shown = Exclude<InspectionView, { state: "none" }>;

/** The real File scope client of two Ready lanes over a recording socket. */
function backend() {
  const lanes = new LaneSet();
  lanes.open(
    [
      { label: "DPM", slot: "DPM", source: 0 },
      { label: "GT", slot: "GT", source: 1 },
    ],
    LANE_SETTINGS,
  );
  lanes.setStatus(0, READY);
  lanes.setStatus(1, READY);
  const sent: ClientMessage[] = [];
  const files = new FileScope(
    lanes,
    (message) => sent.push(message),
    () => () => {},
  );
  return { files, sent };
}

/** The inspector with the memory a viewer would hold for it. */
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

/** Frames 40 ms apart, the first at 01:02:03.004 into the day. */
const timeOf = (frame: number) => 3_723_004_000 + frame * 40_000;

function show(
  inspection: Shown,
  reach: Reach = { source: backend().files, frame: 0, frames: 100, timeOf },
) {
  const view = render(<Viewer inspection={inspection} reach={reach} />);
  return {
    next: (other: Shown, over: Partial<Reach> = {}) =>
      view.rerender(<Viewer inspection={other} reach={{ ...reach, ...over }} />),
  };
}

const button = (name: string) => screen.getByRole("button", { name });

function clipboard() {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  return writeText;
}

const ready = (
  fields: readonly FieldWire[],
  state: "ready" | "unavailable" = "ready",
): Extract<InspectionView, { fields: readonly FieldWire[] }> => ({
  state,
  selection: SELECTION,
  summary: SUMMARY,
  fields,
  pins: new Map(),
  truncated: false,
});

describe("inspector", () => {
  it("shows the motion while the object is in the frame, and unknown for an object without a class", () => {
    show({ ...ready(FIELDS), summary: { ...SUMMARY, className: null } });
    expect(screen.getByText("moving")).toBeTruthy();
    expect(screen.getByText("unknown")).toBeTruthy();
  });

  it("lists the fields in groups, the bulky ones folded, and leaves out empty groups", () => {
    show(ready(FIELDS));
    expect(button("Classification").getAttribute("aria-expanded")).toBe("true");
    for (const name of ["Debug", "Raw", "Images"])
      expect(button(name).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Motion" })).toBeNull();
    expect(screen.queryByText("flags.0")).toBeNull();
    fireEvent.click(button("Debug"));
    expect(screen.getByText("Source")).toBeTruthy();
    expect(screen.getByText("Computed")).toBeTruthy();
    expect(screen.getByText("flags.0")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("says why an absent object has no attributes, and not while it is in the frame", () => {
    const view = show({ state: "absent", selection: SELECTION, reason: "gone", last: SUMMARY });
    expect(screen.getByText("car")).toBeTruthy();
    expect(screen.getByText("Not in this frame")).toBeTruthy();
    expect(
      screen.getByText(/Attributes are only available while an object is in the frame/),
    ).toBeTruthy();
    expect(screen.queryByText("moving")).toBeNull();
    view.next({ state: "absent", selection: SELECTION, reason: "filtered", last: null });
    expect(screen.getByText("Hidden by filter")).toBeTruthy();
    expect(screen.getByText(/hidden by the overlay filter/)).toBeTruthy();
    view.next(ready(FIELDS));
    expect(screen.queryByText("Not in this frame")).toBeNull();
    expect(screen.queryByText(/Attributes are only available/)).toBeNull();
    view.next(ready([], "unavailable"));
    expect(screen.getByText("Details are not available")).toBeTruthy();
    expect(screen.getByText("car")).toBeTruthy();
  });

  it("shows rounded numbers and copies the full values", async () => {
    const writeText = clipboard();
    show(
      ready([
        ...FIELDS,
        { group: "motion", path: ["speed"], value: { kind: "float", value: 0.123456 } },
        {
          group: "classification",
          path: ["score"],
          value: { kind: "float", value: 0.8712 },
          text: "0.87",
          fraction: 0.8712,
        },
      ]),
    );
    expect(screen.getByText("0.1235")).toBeTruthy();
    expect(screen.getByText("0.87")).toBeTruthy();
    await act(async () => {
      fireEvent.click(button("Copy speed"));
      fireEvent.click(button("Copy score"));
    });
    expect(writeText.mock.calls).toEqual([["0.123456"], ["0.8712"]]);
  });

  it("copies complete Raw JSON from a preview using the focused caption or its menu", async () => {
    const writeText = clipboard();
    const { inspections, reply, read, answer } = setup();
    inspections.follow([frame(0)]);
    inspections.select(SELECTION);
    inspections.receive(
      reply(0, {
        state: "Found",
        fields: [
          {
            group: "raw",
            path: ["end_reason"],
            value: { kind: "text", value: "preview" },
            cut: [0, 20000],
          },
        ],
        truncated: true,
        continuation: { token: "held-sample", next: 4096 },
      }),
    );
    if (inspections.view.state !== "ready") throw Error("expected a ready inspection");
    show(inspections.view);
    const caption = button("Raw");
    const complete = JSON.stringify({ end_reason: "x".repeat(20000), frame_number: 17 }, null, 2);
    const finish = async () => {
      expect(read()).toMatchObject({ raw: true, offset: 0, token: "held-sample" });
      expect(writeText).not.toHaveBeenCalled();
      await act(async () => {
        answer({ state: "Chunk", text: complete, total: complete.length, next: null });
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(complete);
    };
    caption.focus();
    fireEvent.keyDown(caption, { key: "c", ctrlKey: true });
    await finish();
    writeText.mockClear();
    fireEvent.contextMenu(caption);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Raw" }));
    await finish();
  });

  it("copies the clicked row's value when several fields share a group and path", async () => {
    const writeText = clipboard();
    show(
      ready([
        {
          group: "classification",
          path: ["candidates", "car", "score"],
          value: { kind: "float", value: 0.9 },
        },
        {
          group: "classification",
          path: ["candidates", "car", "score"],
          value: { kind: "float", value: 0.4 },
        },
      ]),
    );
    const copies = screen.getAllByRole("button", { name: "Copy candidates.car.score" });
    await act(async () => {
      fireEvent.click(copies[1]!);
    });
    expect(writeText).toHaveBeenLastCalledWith("0.4");
  });

  describe("copy confirmation", () => {
    const FEEDBACK = ready([
      CLASS,
      { group: "classification", path: ["kind"], value: { kind: "text", value: "car" } },
      { group: "motion", path: ["speed"], value: { kind: "float", value: 0.5 } },
    ]);
    const without = (path: string) => ({
      ...FEEDBACK,
      fields: FEEDBACK.fields.filter((field) => field.path[0] !== path),
    });
    const other = {
      ...FEEDBACK,
      selection: { ...SELECTION, entity: "8" },
      summary: { ...SUMMARY, entity: "8" },
    };
    const installClipboard = (writeText: () => Promise<void>) =>
      vi.stubGlobal("navigator", { clipboard: { writeText } });
    const copy = (name: string) =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Cop(y|ied) ${name}$`) }));
      });
    /** The rows that say they were copied. */
    const copied = () =>
      screen.queryAllByRole("button", { name: /^Copied / }).map((button) => button.ariaLabel);

    afterEach(() => vi.useRealTimers());

    it("confirms the last copied row for 1500 ms, restarting for each copy and moving to another row", async () => {
      vi.useFakeTimers();
      installClipboard(async () => {});
      show(FEEDBACK);
      await copy("class");
      expect(copied()).toEqual(["Copied class"]);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      await copy("class");
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(copied()).toEqual(["Copied class"]);
      await copy("speed");
      expect(copied()).toEqual(["Copied speed"]);
      act(() => {
        vi.advanceTimersByTime(1499);
      });
      expect(copied()).toEqual(["Copied speed"]);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(copied()).toEqual([]);
    });

    it("confirms nothing when the clipboard is missing or refuses, or the answer is out of date", async () => {
      vi.stubGlobal("navigator", {});
      const view = show(FEEDBACK);
      await copy("class");
      expect(copied()).toEqual([]);
      installClipboard(async () => {
        throw new Error("denied");
      });
      await copy("class");
      expect(copied()).toEqual([]);
      const slow: (() => void)[] = [];
      const writeText = vi
        .fn<(text: string) => Promise<void>>()
        .mockImplementationOnce(() => new Promise<void>((done) => slow.push(done)))
        .mockResolvedValueOnce()
        .mockImplementationOnce(() => new Promise<void>((done) => slow.push(done)))
        .mockResolvedValueOnce()
        .mockImplementationOnce(() => new Promise<void>((done) => slow.push(done)));
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await copy("class");
      await copy("speed");
      await act(async () => slow[0]!());
      expect(copied()).toEqual(["Copied speed"]);
      view.next(other);
      expect(copied()).toEqual([]);
      view.next(FEEDBACK);
      expect(copied()).toEqual([]);
      await copy("class");
      view.next(other);
      await act(async () => slow[1]!());
      expect(copied()).toEqual([]);
      view.next(FEEDBACK);
      await copy("speed");
      await copy("class");
      view.next(without("speed"));
      await act(async () => slow[2]!());
      expect(copied()).toEqual(["Copied class"]);
    });

    it("ends the confirmation when the copied value or field goes, and Ctrl+C copies the row holding focus", async () => {
      const writeText = clipboard();
      const view = show(FEEDBACK);
      const speed = button("Copy speed");
      speed.focus();
      await act(async () => {
        fireEvent.keyDown(speed, { key: "c", ctrlKey: true });
      });
      expect(writeText).toHaveBeenLastCalledWith("0.5");
      expect(copied()).toEqual(["Copied speed"]);
      view.next({
        ...FEEDBACK,
        fields: [
          ...without("speed").fields,
          { group: "motion", path: ["speed"], value: { kind: "float", value: 0.75 } },
        ],
      });
      expect(copied()).toEqual([]);
      view.next(FEEDBACK);
      expect(copied()).toEqual([]);
      await copy("class");
      view.next(without("class"));
      expect(copied()).toEqual([]);
      const debug = (origin: "source" | "decoder"): FieldWire => ({
        group: "debug",
        origin,
        path: ["x"],
        value: { kind: "int", value: "7" },
      });
      view.next(ready([debug("decoder")]));
      fireEvent.click(button("Debug"));
      await copy("x");
      expect(copied()).toEqual(["Copied x"]);
      view.next(ready([debug("source"), debug("decoder")]));
      const xs = () =>
        screen.getAllByRole("button", { name: /^Cop(y|ied) x$/ }).map((button) => button.ariaLabel);
      expect(xs()).toEqual(["Copy x", "Copied x"]);
      fireEvent.click(screen.getAllByRole("button", { name: "Pin x" })[0]!);
      const key = fieldKey(debug("source"));
      view.next({
        ...ready([debug("source"), debug("decoder")]),
        pins: new Map([[key, debug("source")]]),
      });
      const pinned = within(screen.getByRole("region", { name: "Pinned" }));
      await act(async () => {
        fireEvent.click(pinned.getByRole("button", { name: /^Cop(y|ied) debug\.x$/ }));
      });
      expect(copied()).toEqual(["Copied debug.x"]);
      view.next({ ...ready([debug("decoder")]), pins: new Map([[key, debug("decoder")]]) });
      expect(copied()).toEqual([]);
    });
  });

  it("pins a field for the next object, says when it is missing, and drops the pinned list on the last unpin", () => {
    const view = show(ready(FIELDS));
    fireEvent.click(button("Pin class"));
    const key = fieldKey(CLASS);
    view.next({ ...ready(FIELDS), pins: new Map([[key, CLASS]]) });
    const pinned = within(screen.getByRole("region", { name: "Pinned" }));
    expect(pinned.getByTitle("classification.class")).toBeTruthy();
    expect(pinned.getByText("car")).toBeTruthy();

    const next = {
      ...ready([{ group: "motion", path: ["speed"], value: { kind: "int", value: "2" } }]),
      selection: { ...SELECTION, entity: "9" },
      summary: { ...SUMMARY, entity: "9", className: null },
    };
    view.next({ ...next, pins: new Map([[key, undefined]]) });
    const missing = within(screen.getByRole("region", { name: "Pinned" }));
    expect(missing.queryByText("car")).toBeNull();
    expect(missing.queryByText("Not present")).toBeNull();
    view.next({ ...next, pins: new Map([[key, null]]) });
    expect(missing.getByText("Not present")).toBeTruthy();
    expect(missing.queryByRole("button", { name: /^Copy/ })).toBeNull();
    expect(screen.getByText("speed")).toBeTruthy();

    fireEvent.contextMenu(missing.getByTitle("classification.class"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin field" }));
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
  });

  it("offers an absent object the frames it was last and will next be seen on, where there are some", () => {
    const { files, sent } = backend();
    const seek = vi.fn();
    const absent: Shown = { state: "absent", selection: SELECTION, reason: "gone", last: SUMMARY };
    const t = show(absent, { source: files, frame: 30, frames: 100, timeOf, seek });
    const ask = sent.find((message) => message.type === "Appearances");
    expect(ask).toMatchObject({ lane: 0, entity: "7" });
    const answer = (spans: [number, number][], over = {}) =>
      act(() =>
        files.receive(
          found(
            (ask as { request: number }).request,
            {
              kind: "Appearances",
              entity: "7",
              spans,
              truncated: false,
              events: [],
              events_truncated: false,
            },
            over,
          ),
        ),
      );
    // An answer made under another source revision is not the object's.
    answer([[10, 20]], { data_revision: 2 });
    expect(screen.queryByText("Go to last seen")).toBeNull();
    expect(screen.queryByRole("slider", { name: "Presence" })).toBeNull();

    answer([
      [10, 20],
      [40, 50],
    ]);
    fireEvent.click(screen.getByText("Go to last seen"));
    fireEvent.click(screen.getByText("Next appearance"));
    expect(seek.mock.calls).toEqual([[20], [40]]);
    // The strip below the header goes to the frame under a click.
    const strip = screen.getByRole("slider", { name: "Presence" });
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue({ left: 10, width: 200 } as DOMRect);
    fireEvent.click(strip, { clientX: 110 });
    expect(seek.mock.calls.slice(2)).toEqual([[50]]);
    expect(
      screen.getByText(/^Last seen at 01:02:03.804 \(0.4 s ago\)\. Attributes are only/),
    ).toBeTruthy();

    t.next(absent, { frame: 60 });
    expect(screen.queryByText("Next appearance")).toBeNull();
    expect(screen.getByText("Go to last seen")).toBeTruthy();
    t.next(absent, { frame: 5 });
    expect(screen.queryByText("Go to last seen")).toBeNull();
    expect(screen.getByText("Next appearance")).toBeTruthy();
    expect(
      screen.getByText(/^First seen at 01:02:03.404 \(in 0.2 s\)\. Attributes are only/),
    ).toBeTruthy();
    t.next(ready(FIELDS), { frame: 45 });
    expect(screen.queryByText("Next appearance")).toBeNull();
  });

  it("keeps what the backend holds for a lane while its page moves to another object, and frees it when the page closes or changes lane", () => {
    const { files, sent } = backend();
    const releases = () => sent.filter((message) => message.type === "FileRelease");
    const absent = (selection: Shown["selection"]): Shown => ({
      state: "absent",
      selection,
      reason: "gone",
      last: SUMMARY,
    });
    const t = show(absent(SELECTION), { source: files, frame: 0, frames: 100, timeOf });
    t.next(absent({ ...SELECTION, entity: "8" }));
    expect(sent.filter((message) => message.type === "Appearances")).toMatchObject([
      { lane: 0, entity: "7" },
      { lane: 0, entity: "8" },
    ]);
    expect(releases()).toEqual([]);

    t.next(absent({ lane: 1, source: 1, entity: "8" }));
    expect(releases()).toEqual([{ type: "FileRelease", lane: 0 }]);
    cleanup();
    expect(releases()).toEqual([
      { type: "FileRelease", lane: 0 },
      { type: "FileRelease", lane: 1 },
    ]);
  });

  it("draws the fields scrolled into view when the list is longer than the window", () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(20);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    vi.stubGlobal("ResizeObserver", undefined);
    const many = Array.from({ length: 300 }, (_, i) => ({
      group: "motion" as const,
      path: [`m${i}`],
      value: { kind: "int" as const, value: String(i) },
    }));
    show(ready(many));
    expect(screen.queryByText("m200")).toBeNull();

    const list = screen.getAllByRole("list").at(-1)?.parentElement as HTMLElement;
    Object.defineProperty(list, "scrollTop", { value: 200 * 20, configurable: true });
    fireEvent.scroll(list);
    expect(screen.getByText("m200")).toBeTruthy();
  });
});
