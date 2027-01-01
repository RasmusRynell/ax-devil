import { expect, it } from "vite-plus/test";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { scenario } from "../session/fakeScenario";
import { FakeSocket, type Room } from "../session/fakeSession";
import { viewing } from "../session/fakeViews";
import { SessionProvider } from "../session/session";
import { KeptStateProvider } from "../kit/keptState";
import { Sidebar } from "./Sidebar";
import { installFakeSession } from "./shellHarness";

installFakeSession();

it("defaults to thumbnails and keeps unreadable items in the detailed list", async () => {
  render(
    <SessionProvider>
      <KeptStateProvider>
        <Sidebar view="offline" onRun={() => {}} onAddLive={() => {}} />
      </KeptStateProvider>
    </SessionProvider>,
  );
  await act(async () => {});
  const room = FakeSocket.rooms.get("room-1") as Room;
  act(() => room.show(scenario("tree-kinds")));
  expect(screen.getByRole("button", { name: "Thumbnails", pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "List" }));
  expect(screen.getByRole("heading", { name: /^Videos/ })).toBeTruthy();
  expect(screen.getByRole("heading", { name: /^Playlists/ })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: /^Live/ })).toBeNull();
  expect(screen.getByRole("heading", { name: /^Other/ })).toBeTruthy();
  expect(screen.getByRole("searchbox", { name: "Search files" })).toBeTruthy();
});

it("keeps a view's search, sort and folds while another view or no view is shown", async () => {
  const page = (view: "offline" | null) => (
    <SessionProvider>
      <KeptStateProvider>
        {view && <Sidebar view={view} onRun={() => {}} onAddLive={() => {}} />}
      </KeptStateProvider>
    </SessionProvider>
  );
  const { rerender } = render(page("offline"));
  await act(async () => {});
  const room = FakeSocket.rooms.get("room-1") as Room;
  act(() => room.show(scenario("tree-kinds")));
  fireEvent.click(screen.getByRole("button", { name: "List" }));
  fireEvent.click(screen.getByRole("button", { name: "Videos" }));
  expect(screen.queryByRole("tree", { name: "Videos" })).toBeNull();
  const search = () => screen.getByRole("searchbox", { name: "Search files" }) as HTMLInputElement;
  fireEvent.change(search(), { target: { value: "w" } });
  fireEvent.click(screen.getByRole("button", { name: "Sort and filter" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Name" }));

  rerender(page(null));
  rerender(page("offline"));
  expect(search().value).toBe("w");
  fireEvent.click(screen.getByRole("button", { name: "Sort and filter" }));
  expect(screen.getByRole("menuitemcheckbox", { name: "Name" }).getAttribute("aria-checked")).toBe(
    "true",
  );
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.change(search(), { target: { value: "" } });
  expect(screen.queryByRole("tree", { name: "Videos" })).toBeNull();
});

it("counts placed panes, leaves unplaced items available and folds Open during search", async () => {
  const sources = scenario("tree-kinds");
  render(
    <SessionProvider>
      <KeptStateProvider>
        <Sidebar view="offline" onRun={() => {}} onAddLive={() => {}} />
      </KeptStateProvider>
    </SessionProvider>,
  );
  await act(async () => {});
  const room = FakeSocket.rooms.get("room-1") as Room;
  act(() => {
    room.show(sources, "all-open");
    room.publish({ sidebar: room.presenter.sidebar, ...viewing(sources.ids.cam, sources.ids.w) });
  });
  expect(screen.getAllByRole("button", { name: /^Focus / })).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "w.mp4" })).toBeNull();
  expect(screen.getByRole("button", { name: "v.mp4" })).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "w.mp4" } });
  expect(screen.getByRole("button", { name: /^Open/, expanded: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "w.mp4" })).toBeTruthy();
});
