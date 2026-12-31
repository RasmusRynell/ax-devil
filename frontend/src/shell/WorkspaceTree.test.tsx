import { describe, expect, it, vi } from "vite-plus/test";
import { act, fireEvent, renderHook, screen, within } from "@testing-library/react";
import type { ViewerView } from "../generated/api";
import { scenario } from "../session/fakeScenario";
import { FakeSocket } from "../session/fakeSession";
import { viewing } from "../session/fakeViews";
import { registerExport } from "../viewer/exportTargets";
import { useLaneFocus } from "../viewer/laneFocus";
import {
  commands,
  KINDS,
  labels,
  renderTree,
  shown,
  TREE,
  useTreeHarness,
} from "./WorkspaceTree.fixture";

useTreeHarness();

describe("rows", () => {
  it("shows the backend's rows as a tree with levels, hidden ones left out", async () => {
    await renderTree();
    expect(screen.getByRole("heading", { name: "Videos, 2" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Playlists, 1/ })).toBeTruthy();
    expect(screen.getAllByRole("treeitem").map((item) => item.getAttribute("aria-level"))).toEqual([
      "1",
      "1",
      "1",
      "2",
      "3",
    ]);
    expect(labels()).toEqual(["v.mp4", "bad.mp4, unavailable: File not found", "mot", "A", "GT"]);
    expect(screen.getByRole("treeitem", { name: /^mot/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByRole("treeitem", { name: /^A/ }).getAttribute("aria-setsize")).toBe("1");
  });

  it("lists each of several playlists as a row of its own, named by the item, which opens its first entry and cannot be hidden", async () => {
    const runs = scenario("runs");
    await renderTree(runs);
    const rows = screen.getAllByRole("treeitem");
    expect(rows.map((row) => row.getAttribute("aria-level"))).toEqual([
      "1",
      "2",
      "3",
      "1",
      "2",
      "3",
    ]);
    expect(labels()).toEqual(["runs / Train", "A", "GT", "runs / Train (2)", "A", "GT"]);

    fireEvent.doubleClick(rows[3]);
    await act(async () => {});
    expect(shown()).toMatchObject({
      active: 1,
      viewers: { 1: { item: runs.ids.runs, entry: runs.ids["runs/Train (2)/A"] } },
    });
    // Only the playlist whose entry a viewer shows is open, not its sibling of the same item.
    const current = () =>
      screen.getAllByRole("treeitem").map((row) => row.getAttribute("aria-current"));
    expect(current()).toEqual([null, null, null, "true", "true", null]);
    // Another playlist of the item opens in a pane of its own, beside the first.
    fireEvent.doubleClick(rows[0], { ctrlKey: true });
    await act(async () => {});
    expect(current()).toEqual(["true", "true", null, "true", "true", null]);
    expect(shown()).toMatchObject({
      active: 2,
      viewers: {
        1: { item: runs.ids.runs, entry: runs.ids["runs/Train (2)/A"] },
        2: { item: runs.ids.runs, entry: runs.ids["runs/Train/A"], pinned: true },
      },
    });
    fireEvent.contextMenu(rows[3]);
    expect(screen.queryByRole("menuitem", { name: "Hide" })).toBeNull();
  });

  it("names no reason for a failed item when the wire carries none", async () => {
    await renderTree(TREE, "bad-open", "watch");
    expect(labels()).toEqual(["bad.mp4, unavailable"]);
  });

  it("shows hidden rows dimmed, with their lanes, only with Show hidden", async () => {
    await renderTree();
    expect(screen.getByRole("heading", { name: "Playlists, 1, 3 hidden" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sort and filter" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show Hidden Items" }));
    expect(screen.getByRole("heading", { name: "Playlists, 1" })).toBeTruthy();
    expect(labels().slice(2)).toEqual(["mot", "A", "GT", "DPM, hidden", "B, hidden", "GT, hidden"]);
  });
});

describe("opening", () => {
  it("opens the selected entry and marks both it and its playlist as current", async () => {
    await renderTree();
    const row = () => screen.getByRole("treeitem", { name: /^A/ });
    const playlist = () => screen.getByRole("treeitem", { name: /^mot/ });
    expect(row().getAttribute("aria-current")).toBeNull();
    expect(playlist().title).not.toContain("Open in a viewer");
    fireEvent.doubleClick(row());
    await act(async () => {});
    expect(commands()).toEqual([{ type: "openViewer", item: TREE.ids.mot }]);
    expect(shown()).toEqual({
      active: 1,
      viewers: { 1: { item: TREE.ids.mot, pinned: false, entry: TREE.ids["mot/A"] } },
    });
    expect(playlist().getAttribute("aria-current")).toBe("true");
    expect(playlist().title).toContain("Open in a viewer");
    // A picture shows in place of a text tip.
    expect(row().title).toBe("");
    expect(row().getAttribute("aria-current")).toBe("true");
    // The lane of the entry is shown inside it, not by a viewer of its own.
    expect(screen.getByRole("treeitem", { name: /^GT/ }).getAttribute("aria-current")).toBeNull();
  });

  it("opens a video without choosing a lane, then gives the selected playlist lane the keyboard", async () => {
    await renderTree();
    const apply = vi.fn();
    const pane = (viewer: number, entry: string) =>
      renderHook(() => useLaneFocus(viewer, entry, ["GT"], [0], true, apply));
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^v\.mp4/ }));
    await act(async () => {});
    expect(shown()).toEqual({ active: 1, viewers: { 1: { item: TREE.ids.v, pinned: false } } });
    pane(1, "");
    expect(apply).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^GT/ }));
    await act(async () => {});
    expect(shown()).toMatchObject({
      active: 2,
      viewers: { 2: { item: TREE.ids.mot, entry: TREE.ids["mot/A"] } },
    });
    pane(2, TREE.ids["mot/A"]);
    expect(apply).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("opens to the side with Ctrl, at most eight panes, and says so for the ninth, which stays closed", async () => {
    await renderTree(scenario("nine-videos"));
    for (const id of Array.from({ length: 9 }, (_, n) => `v${n + 1}`)) {
      fireEvent.doubleClick(
        screen.getAllByRole("treeitem", { name: new RegExp(`^${id}\\.mp4`) })[0],
        { ctrlKey: true },
      );
      await act(async () => {});
    }
    expect(Object.keys(shown().viewers)).toHaveLength(8);
    expect(Object.values(shown().viewers).every((viewer) => (viewer as ViewerView).pinned)).toBe(
      true,
    );
    expect(commands().filter(({ type }) => type === "openViewer")).toHaveLength(8);
    expect(screen.getByText("Up to 8 panes can be open")).toBeTruthy();
  });

  it("reopens the preview from the beginning for the same row or another entry", async () => {
    const room = await renderTree(TREE, "mot-open");
    const clock = { frame: 7, playing: false, speedCenti: 100, atUs: 0 };
    act(() =>
      room.publish({
        sidebar: room.presenter.sidebar,
        ...viewing([TREE.ids.mot, { entry: TREE.ids["mot/A"], clock }]),
      }),
    );
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^A/ }));
    expect(shown()).toEqual({
      active: 2,
      viewers: { 2: { item: TREE.ids.mot, pinned: false, entry: TREE.ids["mot/A"] } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sort and filter" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show Hidden Items" }));
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^B/ }));
    expect(shown()).toEqual({
      active: 3,
      viewers: { 3: { item: TREE.ids.mot, pinned: false, entry: TREE.ids["mot/B"] } },
    });
  });

  it("opens the current row with Enter, to the side with Ctrl+Enter", async () => {
    await renderTree();
    const tree = screen.getByRole("tree", { name: "Playlists" });
    act(() => tree.focus());
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    fireEvent.keyDown(tree, { key: "Enter" });
    await act(async () => {});
    expect(shown()).toMatchObject({
      active: 1,
      viewers: { 1: { item: TREE.ids.mot, entry: TREE.ids["mot/A"] } },
    });
    fireEvent.keyDown(tree, { key: "Enter", ctrlKey: true });
    await act(async () => {});
    expect(shown().viewers[2]).toMatchObject({
      item: TREE.ids.mot,
      entry: TREE.ids["mot/A"],
      pinned: true,
    });
  });

  it("selects on a click and ignores Space", async () => {
    await renderTree();
    const tree = screen.getByRole("tree", { name: "Playlists" });
    const row = screen.getByRole("treeitem", { name: /^A/ });
    fireEvent.click(row);
    expect(fireEvent.keyDown(tree, { key: " ", cancelable: true })).toBe(true);
    await act(async () => {});
    expect(commands()).toEqual([]);
    expect(tree.getAttribute("aria-activedescendant")).toBe(row.id);
  });

  it("walks on from one section's last row into the next and back, and Home and End span them all", async () => {
    const room = await renderTree();
    const videos = screen.getByRole("tree", { name: "Videos" });
    const playlists = screen.getByRole("tree", { name: "Playlists" });
    const ids = (tree: HTMLElement) =>
      within(tree)
        .getAllByRole("treeitem")
        .map((row) => row.id);
    fireEvent.click(screen.getByRole("treeitem", { name: /^A/ }));
    expect(playlists.getAttribute("aria-activedescendant")).toBe(ids(playlists)[1]);
    act(() => videos.focus());
    fireEvent.keyDown(videos, { key: "ArrowDown" });
    fireEvent.keyDown(videos, { key: "ArrowDown" });
    expect(document.activeElement).toBe(playlists);
    expect(playlists.getAttribute("aria-activedescendant")).toBe(ids(playlists)[0]);
    fireEvent.keyDown(playlists, { key: "ArrowUp" });
    expect(document.activeElement).toBe(videos);
    expect(videos.getAttribute("aria-activedescendant")).toBe(ids(videos)[1]);
    fireEvent.keyDown(videos, { key: "End" });
    expect(playlists.getAttribute("aria-activedescendant")).toBe(ids(playlists)[2]);
    fireEvent.keyDown(playlists, { key: "Home" });
    expect(videos.getAttribute("aria-activedescendant")).toBe(ids(videos)[0]);

    // A control inside another tree keeps the focus it took when the workspace changes.
    const hide = screen.getByRole("button", { name: "Hide A" });
    hide.focus();
    act(() => room.show(TREE));
    expect(document.activeElement).toBe(hide);
  });

  it("says why an unavailable row cannot open and sends nothing; a row still resolving does nothing", async () => {
    await renderTree(KINDS);
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^bad\.mp4/ }));
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe("bad.mp4: File not found");
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^wait\.mp4/ }));
    await act(async () => {});
    expect(commands()).toEqual([]);
    expect(shown().active).toBeUndefined();
  });

  it("says when the backend would not open the viewer, and leaves the preview it would have replaced", async () => {
    await renderTree();
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^v\.mp4/ }));
    await act(async () => {});
    const before = shown();
    expect(before.viewers[before.active].item).toBe(TREE.ids.v);
    FakeSocket.refuseContent = "TooManyStreams";
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: /^A/ }));
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe("Too many videos are open.");
    // The backend may settle the entry of the first viewer meanwhile; no pane was added or replaced.
    expect(shown().active).toBe(before.active);
    expect(shown().viewers[before.active].item).toBe(TREE.ids.v);
    expect(Object.keys(shown().viewers)).toHaveLength(1);
  });
});

describe("items", () => {
  it("allows editing a readable item, and keeps item edits and removal off nested rows", async () => {
    await renderTree(KINDS);
    const menu = (name: RegExp) => fireEvent.contextMenu(screen.getByRole("treeitem", { name }));
    const action = (name: string) => screen.queryByRole("menuitem", { name });
    menu(/^bad\.mp4/);
    expect(action("Edit")).toHaveProperty("disabled", false);
    fireEvent.keyDown(document, { key: "Escape" });
    menu(/^wait\.mp4/);
    expect(action("Open")).toBeNull();
    expect(action("Edit")).toHaveProperty("disabled", false);
    fireEvent.keyDown(document, { key: "Escape" });
    menu(/^mystery/);
    expect(action("Edit")).toBeNull();
    expect(action("Remove")).toHaveProperty("disabled", false);
    fireEvent.keyDown(document, { key: "Escape" });
    menu(/^A/);
    expect(action("Edit")).toBeNull();
    expect(action("Remove")).toBeNull();
    expect(action("Hide")).toHaveProperty("disabled", false);
  });

  it("exports a video from its row once a viewer shows it, and says to open it first until then", async () => {
    await renderTree();
    const exportItem = () => {
      fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^v\.mp4/ }));
      return screen.getByRole("menuitem", { name: "Export Video" }) as HTMLButtonElement;
    };
    const first = exportItem();
    expect(first.disabled).toBe(true);
    expect(first.title).toBe("Open it first");
    fireEvent.keyDown(document, { key: "Escape" });

    const run = vi.fn();
    const leave = registerExport(1, TREE.ids.v, TREE.ids.v, run);
    fireEvent.click(exportItem());
    expect(run).toHaveBeenCalledTimes(1);
    leave();
  });

  it("exports the pane chosen in Open when two panes show the same recording", async () => {
    const room = await renderTree(TREE, "v-open");
    const item = TREE.ids.v;
    act(() => room.publish({ sidebar: room.presenter.sidebar, ...viewing(item, item) }));
    const first = vi.fn();
    const second = vi.fn();
    const leave = [registerExport(1, item, item, first)];
    const command = () =>
      screen.getByRole("menuitem", { name: "Export Video" }) as HTMLButtonElement;
    try {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Focus v.mp4, Pane 2" }));
      expect(command().disabled).toBe(true);
      act(() => {
        leave.push(registerExport(2, item, item, second));
      });
      fireEvent.click(command());
      expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 1]);
    } finally {
      leave.forEach((release) => release());
    }
  });

  it("edits with F2, removes a top-level item with Delete and refuses a nested row", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ decoders: [], resolvers: [] })),
    );
    await renderTree();
    const videos = screen.getByRole("tree", { name: "Videos" });
    fireEvent.keyDown(videos, { key: "F2" });
    expect(await screen.findByRole("dialog", { name: "Edit Video" })).toBeTruthy();
    expect((screen.getByLabelText("Video path") as HTMLInputElement).value).toBe("/data/v/v.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(videos, { key: "Delete" });
    await act(async () => {});
    const tree = screen.getByRole("tree", { name: "Playlists" });
    act(() => tree.focus());
    fireEvent.keyDown(tree, { key: "ArrowDown" });
    fireEvent.keyDown(tree, { key: "Delete" });
    await act(async () => {});
    // A nested row has no Remove of its own, so only the first Delete reached the item.
    expect(commands()).toEqual([{ type: "remove", item: TREE.ids.v }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows selectable video details, numbered playlist entries and the reason a file is unavailable", async () => {
    const info = (name: RegExp) => {
      fireEvent.contextMenu(screen.getByRole("treeitem", { name }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Information" }));
      return within(screen.getByRole("dialog"));
    };
    await renderTree(KINDS);
    const video = info(/^v\.mp4/);
    expect(video.getByText("seekable video")).toBeTruthy();
    expect(video.getByRole("textbox", { name: "overlays" }).textContent).toBe("1");
    expect(video.getByRole("textbox", { name: "handler type" }).textContent).toBe("MOT_FILE");
    const path = video.getByText("/data/v/v.mp4");
    path.focus();
    window.getSelection()?.removeAllRanges();
    fireEvent.keyDown(path, { key: "a", ctrlKey: true });
    expect(window.getSelection()?.toString()).toBe("/data/v/v.mp4");
    fireEvent.click(video.getByRole("button", { name: "Close" }));

    const playlist = info(/^mot/);
    expect(playlist.getByRole("button", { name: "mot / Entry 2" })).toBeTruthy();
    fireEvent.click(playlist.getByRole("button", { name: "Close" }));
    const failed = info(/^bad\.mp4/);
    expect(failed.getByRole("textbox", { name: "Unavailable" }).textContent).toBe("File not found");
  });
});
