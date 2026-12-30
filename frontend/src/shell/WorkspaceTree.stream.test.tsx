import { expect, it } from "vite-plus/test";
import { act, fireEvent, screen } from "@testing-library/react";
import { viewing } from "../session/fakeViews";
import { commands, KINDS, renderTree, shown, useTreeHarness } from "./WorkspaceTree.fixture";

useTreeHarness();

it("starts a pinned stream from its row and asks to close it on Stop", async () => {
  await renderTree(KINDS);
  fireEvent.click(screen.getByRole("button", { name: "Start Lobby" }));
  await act(async () => {});
  expect(commands()).toEqual([{ type: "openViewer", item: KINDS.ids.cam }]);
  expect(shown().viewers).toMatchObject({ 1: { item: KINDS.ids.cam, pinned: true } });
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^Lobby/, current: true }));
  expect(screen.getByRole("menuitem", { name: "Stop stream" })).toHaveProperty("disabled", false);
  fireEvent.keyDown(document, { key: "Escape" });

  fireEvent.click(screen.getByRole("button", { name: "Stop Lobby" }));
  await act(async () => {});
  expect(commands().at(-1)).toEqual({ type: "closeViewer", item: KINDS.ids.cam });
});

it("shows an already open stream beside the recording preview without opening it twice", async () => {
  const room = await renderTree(KINDS, "all-open");
  act(() => room.publish({ ...room.presenter, ...viewing(KINDS.ids.v) }));
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: /^Lobby/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Start stream" }));
  await act(async () => {});
  expect(shown().viewers).toMatchObject({
    1: { item: KINDS.ids.v, pinned: false },
    2: { item: KINDS.ids.cam, pinned: true },
  });
  expect(commands()).toEqual([]);
});

it("keeps a seat without the content power from starting a live stream, saying so, while it still brings a running one forward and opens a recording", async () => {
  const room = await renderTree(KINDS, "all-open", "explore");
  // Lobby and w.mp4 are shown, w.mp4 in front. Dock is open in the Doc with no viewer, and so is v.mp4.
  act(() =>
    room.publish({
      sidebar: { view: "workspace", open: true },
      ...viewing(KINDS.ids.cam, KINDS.ids.w),
      active: 2,
    }),
  );
  const row = (name: RegExp) => screen.getByRole("treeitem", { name });
  const front = () => shown().active;
  expect(front()).toBe(2);

  fireEvent.click(row(/^Dock/));
  fireEvent.keyDown(screen.getByRole("tree", { name: "Live" }), { key: "Enter" });
  await act(async () => {});
  expect(Object.keys(shown().viewers)).toEqual(["1", "2"]);
  expect(commands()).toEqual([]);
  expect(screen.getByRole("alert").textContent).toBe("Dock: Not allowed");

  fireEvent.doubleClick(row(/^Lobby/));
  await act(async () => {});
  expect(front()).toBe(1);
  expect(Object.keys(shown().viewers)).toEqual(["1", "2"]);

  // A recording not shown yet opens in the front pane, as for any seat that views.
  fireEvent.doubleClick(row(/^v\.mp4/));
  await act(async () => {});
  expect(shown().viewers[front()]).toMatchObject({ item: KINDS.ids.v });
});
