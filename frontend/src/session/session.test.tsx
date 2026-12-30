import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { holdPassword } from "../client/access";
import { apiFetch } from "../client/api";
import type { SidebarView, View } from "../generated/api";
import { scenario } from "./fakeScenario";
import { SessionStore } from "./store";
import { EMPTY_VIEW } from "./views";
import { FakeSocket, openJoinLink, type Room } from "./fakeSession";
import {
  SessionProvider,
  useCan,
  useCommand,
  useCursors,
  useRenameWorkspace,
  useSession,
  useView,
} from "./session";

let renders = 0;
let frames: FrameRequestCallback[] = [];
const flushFrames = () => act(() => frames.splice(0).forEach((frame) => frame(0)));

function Probe() {
  const [sidebar, setSidebar] = useView("sidebar");
  const canView = useCan("view");
  const { follow } = useSession();
  renders += 1;
  return (
    <>
      <p>
        {typeof sidebar.view === "string" ? sidebar.view : sidebar.view.plugin.view}{" "}
        {sidebar.open ? "open" : "closed"} {canView ? "editable" : "read-only"}
      </p>
      <button onClick={() => setSidebar({ ...sidebar, view: "live" })}>Show live</button>
      <button onClick={() => setSidebar({ ...sidebar, open: false })}>Hide sidebar</button>
      <button onClick={() => void follow()}>Follow</button>
    </>
  );
}

function Renamer() {
  const { edit } = useRenameWorkspace();
  const command = useCommand();
  return (
    <>
      <button onClick={() => Array.from({ length: 30 }, (_, i) => edit(`Review ${i}`))}>
        Type
      </button>
      <button onClick={() => void command({ type: "follow" })}>Send</button>
    </>
  );
}

function CursorList() {
  return <p>cursors: {[...useCursors().keys()].join(",")}</p>;
}

const app = (
  <SessionProvider>
    <Probe />
    <Renamer />
    <CursorList />
  </SessionProvider>
);
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const view = (sidebar: SidebarView): View => ({
  ...EMPTY_VIEW,
  sidebar: { view: sidebar, open: true },
});

/** Someone else's session, which this tab joined by its link. */
function watch(access: "watch" | "explore", pluginViews = false): Room {
  const room = FakeSocket.host(access);
  room.presenter = view("bookmarks");
  room.pluginViews = pluginViews;
  openJoinLink(room.link);
  render(app);
  return room;
}

async function pluginHeaders() {
  const sent = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ grants: [] }));
  vi.stubGlobal("fetch", sent);
  await apiFetch("/api/plugins/grants/recent?plugin=example");
  return new Headers(sent.mock.calls[0]?.[1]?.headers);
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  FakeSocket.reset();
  renders = 0;
  frames = [];
});

describe("session", () => {
  it("shows the owner's change at once and publishes only the latest one", async () => {
    render(app);
    await screen.findByText("workspace open editable");
    const room = FakeSocket.rooms.get("room-1")!;

    click("Show live");
    click("Hide sidebar");
    expect(screen.getByText("live closed editable")).toBeTruthy();
    expect(room.presenter.sidebar.open).toBe(true);
    flushFrames();
    expect(room.presenter.sidebar).toEqual({ view: "live", open: false });
    expect(FakeSocket.latest.received.filter((message) => message.type === "view")).toHaveLength(1);
  });

  it("shows a following Guest the presenter's view and lets nothing change it", async () => {
    const room = watch("watch");
    expect(await screen.findByText("bookmarks open read-only")).toBeTruthy();

    click("Show live");
    flushFrames();
    expect(screen.getByText("bookmarks open read-only")).toBeTruthy();
    expect(FakeSocket.latest.received.map((message) => message.type)).not.toContain("view");
    act(() => room.publish(view("plugins")));
    expect(screen.getByText("plugins open read-only")).toBeTruthy();
  });

  it("starts exploring from the presenter's view, and goes back with Follow", async () => {
    const room = watch("explore");
    await screen.findByText("bookmarks open editable");

    click("Hide sidebar");
    flushFrames();
    act(() => room.publish(view("plugins")));
    expect(screen.getByText("bookmarks closed editable")).toBeTruthy();
    expect(room.seats[1]?.view?.sidebar.open).toBe(false);

    click("Follow");
    expect(await screen.findByText("plugins open editable")).toBeTruthy();
    expect(room.seats[1]?.view).toBeNull();
  });

  it("stops showing a change the backend refused, once it has settled it", async () => {
    const room = watch("explore");
    await screen.findByText("bookmarks open editable");
    FakeSocket.latest.defer = true;
    click("Hide sidebar");
    flushFrames();

    // The owner stops Guests exploring before the backend gets to the change.
    act(() => room.allow("watch"));
    expect(screen.getByText("bookmarks closed read-only")).toBeTruthy();
    act(() => FakeSocket.latest.flush());
    expect(screen.getByText("bookmarks open read-only")).toBeTruthy();
  });

  it("resumes only a seat belonging to the current role and session", async () => {
    FakeSocket.serverPassword = "owner";
    holdPassword("owner");
    render(app);
    await screen.findByText("workspace open editable");
    const own = FakeSocket.rooms.get("room-1")!;
    act(() => own.allow("watch"));
    cleanup();

    openJoinLink(own.link);
    render(app);
    await screen.findByText("workspace open read-only");
    cleanup();

    const other = FakeSocket.host();
    other.presenter = view("live");
    openJoinLink(other.link);
    expect((await pluginHeaders()).has("X-Seat-Token")).toBe(false);
    render(app);
    await screen.findByText("live open read-only");
    cleanup();

    holdPassword("owner");
    render(app);
    expect(await screen.findByText("workspace open editable")).toBeTruthy();
  });

  it("cancels only the released viewer's queued request while offline", async () => {
    const store = new SessionStore();
    render(
      <SessionProvider store={store}>
        <Probe />
      </SessionProvider>,
    );
    await act(async () => {});
    vi.useFakeTimers();
    act(() => FakeSocket.latest.drop());
    const scene = scenario("one-video");
    const key = { content: scene.ids.a, entry: scene.ids.a, generation: 10 };
    const cancelled = store.requestTicket({ ...key, viewer: 8 }).catch((error: unknown) => error);
    const kept = store.requestTicket({ ...key, viewer: 9 });
    store.releaseStream(8);
    expect(await cancelled).toBeInstanceOf(Error);
    await act(() => vi.advanceTimersByTimeAsync(600));
    await kept;
    expect(
      FakeSocket.latest.received
        .filter((message) => message.type === "command")
        .map((message) => message.cmd),
    ).toEqual([{ type: "requestTicket", key: { ...key, viewer: 9 }, release: [] }]);
  }, 5000);

  it("sends the current Guest token on plugin reads and replays the pending view once after reconnecting", async () => {
    const room = watch("explore", true);
    await screen.findByText("bookmarks open editable");
    const first = FakeSocket.latest;
    const token = room.seats[1]!.resume;
    const before = await pluginHeaders();
    expect(before.get("X-Join-Link")).toBe(room.link);
    expect(before.get("X-Seat-Token")).toBe(token);
    // Regenerating the link leaves this Guest's seat valid.
    room.secret = "regenerated";
    // The change is on its way when the connection drops.
    first.defer = true;
    click("Hide sidebar");
    flushFrames();
    vi.useFakeTimers();

    act(() => first.drop());
    expect(screen.getByRole("status").textContent).toContain("Reconnecting");
    await act(() => vi.advanceTimersByTimeAsync(600));
    const second = FakeSocket.latest;
    const rotated = room.seats[1]!.resume;
    expect(rotated).not.toBe(token);
    expect((await pluginHeaders()).get("X-Seat-Token")).toBe(rotated);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("bookmarks closed editable")).toBeTruthy();

    flushFrames();
    expect(second.received.filter((message) => message.type === "view")).toHaveLength(1);
    expect(room.seats[1]?.view?.sidebar.open).toBe(false);

    // Another reload interrupts admission. Only the rotated token can recover the view with the stale link.
    cleanup();
    render(app);
    FakeSocket.latest.defer = true;
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toContain("Connecting");
    cleanup();
    render(app);
    await act(async () => {});
    expect(screen.getByText("bookmarks closed editable")).toBeTruthy();

    act(() => FakeSocket.latest.endWith(4404, "stopped"));
    expect((await pluginHeaders()).has("X-Seat-Token")).toBe(false);
  });

  it("does not retry a refused link", async () => {
    const room = FakeSocket.host();
    openJoinLink(`${room.id}.wrong`);
    render(app);
    vi.useFakeTimers();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByRole("alert").textContent).toContain("not valid");
    expect(FakeSocket.sockets).toHaveLength(1);
  });

  it("tells the cursor store, not the shell, when a participant's cursor moves", async () => {
    const room = watch("watch");
    await screen.findByText(/^bookmarks/);
    act(() => room.publish(view("live")));
    const rendered = renders;
    const at = { region: "main", scope: "welcome", x: 0.5, y: 0.5 } as const;

    act(() => FakeSocket.latest.cursor(1, at));
    expect(screen.getByText("cursors: 1")).toBeTruthy();
    expect(renders).toBe(rendered);
    act(() => FakeSocket.latest.cursor(1, null));
    expect(screen.getByText("cursors:")).toBeTruthy();
  });

  it("sends a burst of renames as the first and the last, and the last before the next command", async () => {
    render(app);
    await screen.findByText("workspace open editable");
    vi.useFakeTimers();
    const commands = () =>
      FakeSocket.latest.received.flatMap((message) =>
        message.type === "command" ? [message.cmd] : [],
      );

    click("Type");
    expect(commands()).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(1_000));
    expect(commands().map((cmd) => (cmd.type === "content" ? cmd.command : cmd))).toEqual([
      { type: "renameWorkspace", name: "Review 0", epoch: 0 },
      { type: "renameWorkspace", name: "Review 29", epoch: 0 },
    ]);

    click("Type");
    click("Send");
    expect(commands().slice(-2)).toEqual([
      expect.objectContaining({
        command: { type: "renameWorkspace", name: "Review 29", epoch: 0 },
      }),
      { type: "follow" },
    ]);
  });

  it("does not send a name typed for a workspace that was replaced", async () => {
    render(app);
    await screen.findByText("workspace open editable");
    vi.useFakeTimers();
    const renamed = () =>
      FakeSocket.latest.received.filter(
        (message) => message.type === "command" && message.cmd.type === "content",
      );

    click("Type");
    expect(renamed()).toHaveLength(1);
    act(() =>
      FakeSocket.latest.emit({
        type: "doc",
        docRev: 99,
        doc: scenario("empty").doc("kept"),
      }),
    );
    act(() => void vi.advanceTimersByTime(1_000));
    expect(renamed()).toHaveLength(1);
  });
});
