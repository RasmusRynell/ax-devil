import { describe, expect, it } from "vite-plus/test";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { scenario } from "../session/fakeScenario";
import { FakeSocket } from "../session/fakeSession";
import { commands, labels, renderTree, shown, TREE, useTreeHarness } from "./WorkspaceTree.fixture";

useTreeHarness();

describe("hiding", () => {
  function showHidden() {
    fireEvent.click(screen.getByRole("button", { name: "Sort and filter" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show Hidden Items" }));
  }

  it("hides a lane and an entry from the row's button or its menu once the Doc changes", async () => {
    await renderTree();
    fireEvent.click(screen.getByRole("button", { name: "Hide GT" }));
    await act(async () => {});
    expect(screen.queryByRole("treeitem", { name: /^GT/ })).toBeNull();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^A/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide" }));
    await act(async () => {});
    expect(commands()).toEqual([
      { type: "setHidden", target: { entry: TREE.ids["mot/A"], lane: "GT" }, hidden: true },
      { type: "setHidden", target: { entry: TREE.ids["mot/A"] }, hidden: true },
    ]);
    expect(screen.queryByRole("treeitem", { name: /^A/ })).toBeNull();
  });

  it("unhides a hidden row, and offers no hiding for a video, a playlist or a failed item", async () => {
    await renderTree();
    expect(screen.queryByRole("button", { name: /^Hide v.mp4/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Hide mot/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Hide bad/ })).toBeNull();
    showHidden();
    fireEvent.click(screen.getByRole("button", { name: "Unhide B" }));
    await act(async () => {});
    expect(commands()).toEqual([
      { type: "setHidden", target: { entry: TREE.ids["mot/B"] }, hidden: false },
    ]);
  });

  it("opens a hidden lane only through Unhide and Open", async () => {
    await renderTree();
    showHidden();
    const lane = () => screen.getByRole("treeitem", { name: /^DPM/ });
    fireEvent.doubleClick(lane());
    await act(async () => {});
    expect(commands()).toEqual([]);
    expect(shown().viewers).toEqual({});

    fireEvent.contextMenu(lane());
    expect(screen.getByRole("menuitem", { name: "Open" }).hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByRole("menuitem", { name: "Open to the Side" }).hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Unhide and Open" }));
    await act(async () => {});
    expect(commands()).toEqual([
      { type: "setHidden", target: { entry: TREE.ids["mot/A"], lane: "DPM" }, hidden: false },
      { type: "openViewer", item: TREE.ids.mot },
    ]);
    expect(shown().viewers).toMatchObject({
      1: { item: TREE.ids.mot, entry: TREE.ids["mot/A"] },
    });
  });

  it("keeps Right on a playlist with only hidden entries until Show hidden reveals them", async () => {
    await renderTree(scenario("playlist-groups"), "p-hidden");
    const tree = screen.getByRole("tree", { name: "Playlists" });
    const playlist = screen.getByRole("treeitem", { name: "list / P" });
    fireEvent.click(playlist);
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    expect(tree.getAttribute("aria-activedescendant")).toBe(playlist.id);
    expect(playlist.hasAttribute("aria-expanded")).toBe(false);

    showHidden();
    fireEvent.click(playlist);
    fireEvent.keyDown(tree, { key: "ArrowLeft" });
    expect(playlist.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    expect(playlist.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    expect(screen.getByRole("treeitem", { selected: true }).textContent).toBe("A, hidden");
  });

  it("says why the backend refused", async () => {
    await renderTree();
    FakeSocket.refuseContent = "NotAllowed";
    fireEvent.click(screen.getByRole("button", { name: "Hide A" }));
    await act(async () => {});
    expect(
      within(screen.getByRole("alert")).getByText("Your role in this session cannot do that."),
    ).toBeTruthy();
  });

  it("is disabled for a seat that may not change the workspace", async () => {
    await renderTree(TREE, "mot-open", "explore");
    expect((screen.getByRole("button", { name: "Hide GT" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^GT/ }));
    expect(screen.getByRole("menuitem", { name: "Hide" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Show Only This Lane" })).toBeNull();
  });

  it("closes the row menu with Escape", async () => {
    await renderTree();
    const tree = screen.getByRole("tree", { name: "Videos" });
    fireEvent.keyDown(tree, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(tree);
  });
});

const search = (text: string) =>
  fireEvent.change(screen.getByRole("searchbox", { name: "Search items" }), {
    target: { value: text },
  });
const topLevel = () =>
  screen
    .queryAllByRole("treeitem")
    .filter((row) => row.getAttribute("aria-level") === "1")
    .map((row) => row.textContent);

describe("search", () => {
  it("reveals a match inside a collapsed row and a folded section, and clearing brings the folds back", async () => {
    await renderTree();
    fireEvent.keyDown(screen.getByRole("tree", { name: "Playlists" }), { key: "ArrowLeft" });
    expect(labels()).toEqual(["v.mp4", "bad.mp4, unavailable: File not found", "mot"]);
    search(" gt");
    expect(labels()).toEqual(["mot", "A", "GT"]);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(labels()).toEqual(["v.mp4", "bad.mp4, unavailable: File not found", "mot"]);

    fireEvent.click(screen.getByRole("button", { name: "Playlists" }));
    expect(screen.queryByRole("tree", { name: "Playlists" })).toBeNull();
    search("GT");
    expect(labels()).toEqual(["mot", "A", "GT"]);
    // Folding during the search lasts until the text changes and leaves the saved fold alone.
    fireEvent.click(screen.getByRole("button", { name: "Playlists" }));
    expect(screen.queryByRole("tree", { name: "Playlists" })).toBeNull();
    search("gt");
    expect(labels()).toEqual(["mot", "A", "GT"]);
    fireEvent.click(screen.getByRole("button", { name: "Playlists" }));
    search("");
    expect(screen.queryByRole("tree", { name: "Playlists" })).toBeNull();
  });

  it("says when nothing matches", async () => {
    await renderTree();
    search("absent");
    expect(screen.getByText("No matches")).toBeTruthy();
    expect(screen.queryByRole("tree")).toBeNull();
  });
});

describe("Sort", () => {
  it("keeps the Name order when the workspace changes", async () => {
    const places = scenario("tree-locations");
    const room = await renderTree(places);
    fireEvent.click(screen.getByRole("button", { name: "Sort and filter" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Name" }));
    act(() => room.show(places, "added"));
    expect(topLevel()).toEqual([
      "a.mp4",
      "ab.mp4",
      "also-none.mp4, unavailable: File not found",
      "B.mp4",
      "c.mp4",
      "none.mp4, unavailable: File not found",
      "same.mp4, p",
      "same.mp4, q",
    ]);
  });
});
