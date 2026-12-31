import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { readyLane } from "../inspect/fakeFileAnswer";
import { FRESH_MEMORY } from "../inspect/fields";
import { FileScope } from "../inspect/fileScope";
import type { Inspections } from "../inspect/inspection";
import { CLASS, frame, found, SELECTION, setup } from "../inspect/inspectionTestRig";
import { fullSample } from "../present/fixtures";
import type { FieldWire } from "../stream/protocol";
import { Inspector, type Reach } from "./Inspector";

function show(owner: Inspections) {
  const reach: Reach = {
    source: new FileScope(
      readyLane(),
      () => {},
      () => () => {},
    ),
    frame: 0,
    frames: 100,
    timeOf: (f) => f * 40_000,
  };
  function Viewer() {
    const [memory, onMemory] = useState(FRESH_MEMORY);
    useEffect(() => {
      owner.setPins(memory.pins);
    }, [memory.pins]);
    const inspection = owner.view;
    if (inspection.state === "none") throw Error("expected a selection");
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
  const view = render(<Viewer />);
  return () => view.rerender(<Viewer />);
}

const speed = (value: string): FieldWire => ({
  group: "motion",
  path: ["speed"],
  value: { kind: "text", value },
});

const slow = () =>
  act(() => {
    vi.runOnlyPendingTimers();
  });

describe("inspector loading transitions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows a first summary immediately, then holds each score with its own fields until replacement, timeout or object switch", () => {
    const { inspections, reply } = setup();
    inspections.follow([frame(0)]);
    inspections.select(SELECTION);
    const refresh = show(inspections);
    expect(screen.getByText(/score 0.82/)).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    slow();
    expect(screen.getByText("Loading…")).toBeTruthy();

    inspections.receive(reply(0, found(speed("walking"))));
    refresh();
    const row = screen.getByRole("button", { name: "Copy speed" });
    row.focus();
    inspections.follow([frame(1, fullSample([{ id: "7", class: "car", score: 0.92 }]))]);
    refresh();
    expect(screen.getByText(/score 0.82/)).toBeTruthy();
    expect(screen.getByText("walking")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    inspections.receive(reply(1, found(speed("running"))));
    refresh();
    expect(screen.getByText("score 0.92")).toBeTruthy();
    expect(screen.getByText("running")).toBeTruthy();
    expect(document.activeElement).toBe(row);

    inspections.follow([frame(2)]);
    refresh();
    slow();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByText(/score 0.82/)).toBeTruthy();
    expect(screen.queryByText("running")).toBeNull();

    inspections.receive(reply(2, found(speed("walking"))));
    refresh();
    inspections.select({ ...SELECTION, entity: "9" });
    refresh();
    expect(screen.getByText("human")).toBeTruthy();
    expect(screen.queryByText("walking")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("holds only pending pin values briefly while another pin is already current", () => {
    const { inspections, reply, answer, read } = setup();
    const note = (name: string, value: string, ordinal: number): FieldWire => ({
      group: "debug",
      path: [name],
      identity: `full-${name}`,
      value: { kind: "text", value },
      cut: [ordinal, 20000],
      path_cut: [ordinal, 24000],
    });
    const previous = note("a", "old preview", 1);
    inspections.follow([frame(0)]);
    inspections.select(SELECTION);
    inspections.receive(reply(0, found(CLASS, previous)));
    const refresh = show(inspections);
    fireEvent.click(screen.getByRole("button", { name: "Pin class" }));
    fireEvent.click(screen.getByRole("button", { name: "Debug" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin a" }));
    answer({
      state: "Pins",
      fields: [
        [0, CLASS],
        [1, previous],
      ],
      next: null,
    });
    refresh();

    const van: FieldWire = { ...CLASS, value: { kind: "text", value: "van" } };
    inspections.follow([frame(1, fullSample([{ id: "7", class: "van" }]))]);
    inspections.receive(
      reply(1, {
        state: "Found",
        fields: [van, note("b", "different field", 1)],
        truncated: true,
        continuation: { token: "next-frame", next: 4096 },
      }),
    );
    answer({ state: "Pins", fields: [[0, van]], next: 4096 });
    refresh();
    const pinned = within(screen.getByRole("region", { name: "Pinned" }));
    expect(pinned.getByText("van")).toBeTruthy();
    expect(pinned.getByText("old preview")).toBeTruthy();
    // Field b now owns ordinal 1. Neither a click, Ctrl+C nor Copy Path may read b for a.
    const pending = read();
    const copy = pinned.getByRole("button", { name: "Copy debug.a" });
    fireEvent.click(copy);
    const pin = pinned.getByRole("button", { name: "Unpin debug.a" });
    pin.focus();
    fireEvent.keyDown(pin, { key: "c", ctrlKey: true });
    expect(read()).toBe(pending);
    fireEvent.contextMenu(pin);
    expect(screen.queryByRole("menuitem", { name: /Copy Path/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Unpin field" }), { key: "Escape" });
    expect(pinned.queryByText("Loading…")).toBeNull();
    slow();
    expect(pinned.getByText("Loading…")).toBeTruthy();
    expect(pinned.queryByText("old preview")).toBeNull();
    expect(pinned.getByText("van")).toBeTruthy();

    answer({ state: "Pins", fields: [[1, note("a", "new preview", 4096)]], next: null });
    refresh();
    expect(pinned.getByText("new preview")).toBeTruthy();
    expect(pinned.queryByText("Loading…")).toBeNull();
    fireEvent.click(pinned.getByRole("button", { name: "Copy debug.a" }));
    expect(read()).toMatchObject({ field: 4096, token: "next-frame" });
    fireEvent.click(pinned.getByRole("button", { name: "Unpin classification.class" }));
    refresh();
    expect(pinned.getByText("new preview")).toBeTruthy();
    expect(pinned.queryByText("van")).toBeNull();
  });
});
