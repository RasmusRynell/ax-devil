import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { fullSample } from "../present/fixtures";
import { file, FRAME, ids, measureList, mount, search, showFile } from "./panelRig";

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Object pages", () => {
  const page = () => screen.getByRole("region", { name: "Object page" });
  const title = () => within(page()).getByRole("heading").textContent;
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  const edges = () => [button("Previous in list").disabled, button("Next in list").disabled];
  const marked = () =>
    screen
      .getAllByRole("option")
      .filter((row) => row.getAttribute("aria-selected") === "true")
      .map((row) => row.firstElementChild?.textContent);

  it("opens from a row, and each way back returns one level to the list as it was left", () => {
    const { answer, selected, outside } = mount();
    showFile();
    search("class:car");
    answer([file("7", 3), file("9", 8), file("40", 55)]);
    const panel = screen.getByRole("complementary", { name: "Media tools" });
    const ways = [
      () => fireEvent.click(button("Back to Objects")),
      () => fireEvent.keyDown(page(), { key: "Escape" }),
      () => fireEvent.keyDown(page(), { key: "Backspace" }),
      () => fireEvent.mouseDown(panel, { button: 3 }),
    ];
    for (const back of ways) {
      fireEvent.click(screen.getAllByRole("option")[1]);
      expect(title()).toBe("9");
      back();
      expect(screen.queryByRole("region", { name: "Object page" })).toBeNull();
      expect(ids()).toEqual(["7", "9", "40"]);
      expect(screen.getByRole("radio", { name: "File" })).toHaveProperty("checked", true);
      expect(screen.getByRole("textbox", { name: "Search objects" })).toHaveProperty(
        "value",
        "class:car",
      );
      expect(marked()).toEqual(["9"]);
    }
    expect(selected).toEqual(["9", null, "9", null, "9", null, "9", null]);
    // The keys that went back were spent; with no page open the same Escape is the viewer's.
    expect(outside).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(outside).toHaveBeenCalledOnce();
    // The release of the mouse's Back button is not left to the browser.
    expect(fireEvent.mouseUp(panel, { button: 3 })).toBe(false);
  });

  it("steps through the list as it is now without moving the video, and not from an object it lost", () => {
    const { source, selected, play } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Sort by ID" }));
    fireEvent.click(screen.getByRole("button", { name: /^Sort by ID/ }));
    search("class:car");
    expect(ids()).toEqual(["9", "7"]);
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(edges()).toEqual([true, false]);
    fireEvent.click(button("Next in list"));
    expect(title()).toBe("7");
    expect(edges()).toEqual([false, true]);
    expect(selected).toEqual(["9", "7"]);

    play(fullSample([{ id: "9", class: "car", score: 0.6, confidence: 0.9, box: [0, 0, 1, 1] }]));
    expect(edges()).toEqual([true, true]);
    play(FRAME);
    expect(edges()).toEqual([false, true]);
    expect(source.seek).not.toHaveBeenCalled();
  });

  it("keeps the filtered File list through a reopen and relocates its open object after replacement", () => {
    measureList();
    const { queries, answer, selected, source, reread } = mount();
    const rows = Array.from({ length: 400 }, (_, i) => file(`r${i}`, i));
    showFile();
    search("class:car");
    answer(rows);
    const list = screen.getByRole("listbox").closest(".overflow-y-auto") as HTMLElement;
    fireEvent.scroll(list, { target: { scrollTop: 208 * 20 } });
    answer(rows);
    fireEvent.click(screen.getByText("r200"));
    // Row 199 is not loaded yet, so there is nothing to step to.
    expect(edges()).toEqual([true, false]);
    answer(rows);
    expect(edges()).toEqual([false, false]);
    fireEvent.click(button("Previous in list"));
    expect(title()).toBe("r199");
    expect(selected).toEqual(["r200", "r199"]);
    // Only the row's own activation went to the object's first frame; the step did not.
    expect(source.seek.mock.calls).toEqual([[200]]);
    fireEvent.click(button("Toggle media tools"));
    expect(screen.queryByRole("region", { name: "Object page" })).toBeNull();
    fireEvent.click(button("Toggle media tools"));
    expect(title()).toBe("r199");
    answer(rows);
    expect(queries().at(-1)?.query.groups).toEqual([
      [{ path: "class", op: "eq", value: "car", negated: false }],
    ]);
    expect(edges()).toEqual([false, false]);
    fireEvent.click(button("Next in list"));
    expect(title()).toBe("r200");
    // The replacement moves r200 to row 40 outside the requested window and changes its neighbour.
    const moved = rows.slice(160);
    moved[41] = file("r201-new", 201);
    act(() => reread(2));
    answer(moved, { data_revision: 2 });
    expect(queries().at(-1)?.locate).toBe("r200");
    answer(moved, { data_revision: 2 });
    expect(edges()).toEqual([false, false]);
    fireEvent.click(button("Next in list"));
    expect(title()).toBe("r201-new");
  });

  it("lets viewer playback shortcuts pass through from lists and pages, while keeping text input and control activation local", () => {
    const { outside } = mount();
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "." });
    fireEvent.keyDown(list, { key: "," });
    fireEvent.keyDown(list, { key: " " });
    expect(outside).toHaveBeenCalledTimes(3);

    // Arrow keys and Enter stay with the listbox; resize keys stay with dividers; Space on a button or radio stays local.
    outside.mockClear();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("separator", { name: "Resize media tools" }), {
      key: "ArrowLeft",
    });
    fireEvent.keyDown(screen.getByRole("radio", { name: "File" }), { key: " " });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search objects" }), { key: "." });
    expect(outside).not.toHaveBeenCalled();

    // Stepping from an open object page also reaches the viewer.
    fireEvent.click(screen.getAllByRole("option")[0]);
    fireEvent.keyDown(page(), { key: "." });
    expect(outside).toHaveBeenCalledOnce();
  });
});
