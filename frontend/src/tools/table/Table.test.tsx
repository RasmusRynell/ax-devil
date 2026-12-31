import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Column } from "./columns";
import { Table } from "./Table";

type Row = { id: string; name: string; value: number };

const COLUMNS: Column<Row>[] = [
  { key: "id", title: "ID", kind: "id", text: (row) => row.id, sortable: true },
  { key: "name", title: "Name", kind: "text", text: (row) => row.name, stretch: true },
  { key: "value", title: "Value", kind: "number", text: (row) => String(row.value) },
];

const rowAt = (index: number): Row => ({ id: `row-${index}`, name: `Name ${index}`, value: index });

function table(
  tableKey: string,
  count = 100_000,
  order: readonly Row[] | null = null,
  onActivate: (row: Row) => void = () => {},
  generation = "",
) {
  return (
    <Table<Row>
      tableKey={tableKey}
      label="Rows"
      columns={COLUMNS}
      count={count}
      rowAt={(index) => (order ? order[index] : rowAt(index))}
      keyOf={(row) => row.id}
      indexOf={(key) => (order ? order.findIndex((row) => row.id === key) : Number(key.slice(4)))}
      selected={null}
      sort={{ key: "id", descending: false }}
      onSort={() => {}}
      onActivate={onActivate}
      generation={generation}
      cursorId={(row) => `row:${row.id}`}
    />
  );
}

/** Gives every element the size of a 20-pixel row list that is 200 pixels tall and 600 wide. */
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(20);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Table", () => {
  it("draws only the rows in view, however many there are", () => {
    render(table("windowed"));
    const drawn = screen.getAllByRole("option");
    // Ten rows are in view; a few more on each side keep scrolling free of gaps.
    expect(drawn.length).toBeGreaterThanOrEqual(10);
    expect(drawn.length).toBeLessThanOrEqual(10 + 2 * 8);
    expect(drawn[0].getAttribute("aria-setsize")).toBe("100000");
  });

  it("keeps the cursor on its row while the rows change places", () => {
    const [a, b, c] = [rowAt(1), rowAt(2), rowAt(3)];
    const onActivate = vi.fn();
    const { rerender } = render(table("moving", 3, [a, b, c], onActivate));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    rerender(table("moving", 3, [c, a, b], onActivate));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(onActivate).toHaveBeenCalledWith(b, 2);

    // A cursor whose row has gone is on no row, so Enter activates nothing.
    rerender(table("moving", 2, [c, a], onActivate));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it("goes to a row that is not loaded, opens it with that one Enter once it is, and stays on it wherever the rows then go", () => {
    const rows = Array.from({ length: 40 }, (_, i) => rowAt(i));
    const onActivate = vi.fn();
    const { rerender } = render(table("unloaded", 40, rows.slice(0, 5), onActivate));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "End" });
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(onActivate).not.toHaveBeenCalled();

    rerender(table("unloaded", 40, rows, onActivate));
    expect(onActivate).toHaveBeenCalledOnce();
    expect(onActivate).toHaveBeenLastCalledWith(rows[39], 39);
    rerender(table("unloaded", 40, [...rows].reverse(), onActivate));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(onActivate).toHaveBeenLastCalledWith(rows[39], 0);
  });

  it("drops an Enter still waiting for its row when the list is replaced, instead of opening what lands there", () => {
    const rows = Array.from({ length: 40 }, (_, i) => rowAt(i));
    const onActivate = vi.fn();
    const { rerender } = render(table("replaced", 40, rows.slice(0, 5), onActivate, "a"));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "End" });
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    // The order changes before the page arrives, and the row at that position is another.
    rerender(table("replaced", 40, rows.slice(0, 5), onActivate, "b"));
    // Back to the first list, whose rows then arrive: the dropped Enter does not come back.
    rerender(table("replaced", 40, rows.slice(0, 5), onActivate, "a"));
    rerender(table("replaced", 40, [...rows].reverse(), onActivate, "a"));
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("shows a copied row's check for the full time after its latest copy", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    render(table("copied", 3, [rowAt(1), rowAt(2), rowAt(3)]));
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const copy = () =>
      act(async () => {
        fireEvent.keyDown(screen.getByRole("listbox"), { key: "c", ctrlKey: true });
      });

    await copy();
    expect(screen.queryByText("Copied")).not.toBeNull();
    await wait(1000);
    await copy();
    await wait(1000);
    expect(screen.queryByText("Copied")).not.toBeNull();
    await wait(1000);
    expect(screen.queryByText("Copied")).toBeNull();
  });

  it("ignores late clipboard writes after a newer copy or after closing the table", async () => {
    const writes: { text: string; finish: () => void; refuse: () => void }[] = [];
    const writeText = (text: string) =>
      new Promise<void>((finish, refuse) => {
        writes.push({ text, finish, refuse });
      });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const fallback = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { value: fallback, configurable: true });
    try {
      const { unmount } = render(table("objects", 1));
      render(table("events", 2, [rowAt(1), rowAt(2)]));
      const buttons = screen.getAllByTitle("Copy Row");
      for (const button of buttons) fireEvent.click(button);
      await act(async () => writes[2].finish());
      expect(writes[2].text).toContain("row-2");
      await act(async () => {
        writes[0].refuse();
        writes[1].finish();
      });
      expect(fallback).not.toHaveBeenCalled();
      expect(screen.getByText("Copied").closest('[role="option"]')?.textContent).toContain("row-2");

      fireEvent.click(buttons[0]);
      unmount();
      await act(async () => writes[3].refuse());
      expect(fallback).not.toHaveBeenCalled();

      fireEvent.click(buttons[1]);
      await act(async () => writes[4].refuse());
      expect(fallback).toHaveBeenCalledExactlyOnceWith("copy");
      expect(screen.getByText("Copied").closest('[role="option"]')?.textContent).toContain("row-1");
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("keeps the width the user gave a column when the table is drawn again", () => {
    const width = () =>
      Number(screen.getByRole("separator", { name: "Resize ID" }).getAttribute("aria-valuenow"));
    const { unmount } = render(table("resized"));
    // The last column ends at the table's edge: nothing to resize it against.
    expect(screen.queryByRole("separator", { name: "Resize Value" })).toBeNull();
    const before = width();
    expect(before).toBeGreaterThan(0);
    fireEvent.keyDown(screen.getByRole("separator", { name: "Resize ID" }), { key: "ArrowRight" });
    const after = width();
    expect(after).toBeGreaterThan(before);

    unmount();
    render(table("resized"));
    expect(width()).toBe(after);
    cleanup();
    render(table("another"));
    expect(width()).toBe(before);
  });
});

describe("Table dividers", () => {
  const width = () =>
    Number(screen.getByRole("separator", { name: "Resize ID" }).getAttribute("aria-valuenow"));

  it("sizes a column by dragging its divider and returns it to its content's width on a double click", () => {
    HTMLElement.prototype.setPointerCapture = vi.fn();
    render(table("dragged"));
    const divider = screen.getByRole("separator", { name: "Resize ID" });
    const fitted = width();
    fireEvent.pointerDown(divider, { pointerId: 1, clientX: 100 });
    // A move with no button down is not a drag.
    fireEvent.pointerMove(divider, { pointerId: 1, clientX: 120, buttons: 0 });
    expect(width()).toBe(fitted);
    fireEvent.pointerMove(divider, { pointerId: 1, clientX: 140, buttons: 1 });
    fireEvent.pointerUp(divider, { pointerId: 1 });
    expect(width()).toBe(fitted + 40);

    fireEvent.doubleClick(divider);
    expect(width()).toBe(fitted);
  });
});

describe("Table following a line", () => {
  const props = {
    tableKey: "followed",
    label: "Rows",
    columns: COLUMNS,
    count: 1000,
    rowAt,
    keyOf: (row: Row) => row.id,
    indexOf: (key: string) => Number(key.slice(4)),
    selected: null,
    sort: { key: "id", descending: false },
    onSort: () => {},
    onActivate: () => {},
    cursorId: (row: Row) => `row:${row.id}`,
  };
  const scroller = () => screen.getByRole("listbox").closest<HTMLElement>(".overflow-y-auto")!;

  it("keeps the line in view while following, stops when the user scrolls it away and follows again when they bring it back", () => {
    // jsdom does not scroll: a scroller that remembers where it was put.
    const tops = new WeakMap<Element, number>();
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (
      this: HTMLElement,
      value: number,
    ) {
      tops.set(this, value);
    });
    const onFollowing = vi.fn();
    const at = (line: number, following: boolean) => (
      <Table<Row> {...props} follow={{ line, keep: "third", following, onFollowing }} />
    );
    const { rerender } = render(at(100, true));
    // The row above the line goes a third of the view (200 tall, rows 20) from the top.
    expect(scroller().scrollTop).toBe(99 * 20 - 66);
    fireEvent.scroll(scroller());
    expect(onFollowing).not.toHaveBeenCalled();

    // The user scrolls to the top: the line is out of view, and following ends.
    tops.set(scroller(), 0);
    fireEvent.scroll(scroller());
    expect(onFollowing).toHaveBeenLastCalledWith(false);
    rerender(at(120, false));
    expect(scroller().scrollTop).toBe(0);

    // They scroll back to where it is: following begins again, and the line moving on is followed only once it leaves.
    tops.set(scroller(), 119 * 20 - 100);
    fireEvent.scroll(scroller());
    expect(onFollowing).toHaveBeenLastCalledWith(true);
    rerender(at(121, true));
    expect(scroller().scrollTop).toBe(119 * 20 - 100);
    rerender(at(400, true));
    expect(scroller().scrollTop).toBe(399 * 20 - 66);
  });
});
