import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { readyLane } from "../inspect/fakeFileAnswer";
import { useDifferences } from "../lanes/LaneMenuDiff";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { FakeSocket } from "../session/fakeSession";
import { scenario } from "../session/fakeScenario";
import { viewing } from "../session/fakeViews";
import { SessionProvider } from "../session/session";
import { SessionStore } from "../session/store";
import { setup, videoFrame } from "./fakePlayback";
import { PlaylistSteps, usePlaylistDifferences } from "./playlistDifferences";
import type { ClientMessage } from "../stream/protocol";
import {
  Viewer,
  flushFrames,
  installViewerHarness,
  setSpeed,
  slider,
  sockets,
  speed,
} from "./videoViewerHarness";

// The picture needs WebGL; this suite is about the stream behind it.
vi.mock("./VideoCanvas", () => ({ VideoCanvas: () => null }));

installViewerHarness();
const s = scenario("playlist");

it("keeps the chosen slots across entries without substituting another visible lane", () => {
  const base = readyLane().states[0];
  const lanes = ["A", "B", "C"].map((slot) => ({ ...base, label: slot, slot }));
  const { result, rerender } = renderHook(
    ({ shown, suffix, slots }) =>
      useDifferences(
        lanes.map((lane, i) => ({ ...lane, slot: slots[i], label: `${lane.slot}${suffix}` })),
        shown,
        false,
      ),
    { initialProps: { shown: [0, 1, 2], suffix: "", slots: ["A", "B", "C"] } },
  );
  act(() => result.current.controls(0)!.choose("B", true));
  rerender({ shown: [0, 2], suffix: "", slots: ["A", "B", "C"] });
  expect(result.current.comparison).toBeNull();
  rerender({ shown: [0, 2], suffix: "", slots: ["X", "Y", "Z"] });
  expect(result.current.comparison).toMatchObject({ a: 0, b: 2 });
  rerender({ shown: [0, 1, 2], suffix: " next", slots: ["A", "B", "C"] });
  expect(result.current.comparison).toMatchObject({ a: 0, b: 1 });
});
const { list } = s.ids;
const [A, B] = [s.ids["list/A"], s.ids["list/B"]];

it("crosses empty videos in both directions and pauses at the near end's first changed frame", async () => {
  const clips = await Promise.all([setup(), setup(), setup()]);
  for (const { server } of clips) server.open(20);
  const runs = [
    { start: 3, end: 6 },
    { start: 12, end: 17 },
  ];
  let blocked = false;
  function Buttons({ index }: { index: number }) {
    const button = usePlaylistDifferences(
      clips[index].stream,
      "ready",
      true,
      blocked && index === 1,
      {
        runs: index === 1 ? [] : runs,
      },
    );
    return (
      <>
        {button("previous")}
        {button("next")}
      </>
    );
  }
  function Playlist() {
    const [entry, choose] = useState("0");
    const index = Number(entry);
    return (
      <PlaylistSteps
        value={{
          entry,
          choose,
          previous: index > 0 ? String(index - 1) : undefined,
          next: index < 2 ? String(index + 1) : undefined,
        }}
      >
        <Buttons index={index} />
      </PlaylistSteps>
    );
  }
  render(<Playlist />);
  fireEvent.click(screen.getByRole("button", { name: "First difference in next video" }));
  expect(clips[2].stream.getSnapshot()).toMatchObject({ playhead: 3, playing: false });
  fireEvent.click(screen.getByRole("button", { name: "Last difference in previous video" }));
  expect(clips[0].stream.getSnapshot()).toMatchObject({ playhead: 12, playing: false });
  blocked = true;
  fireEvent.click(screen.getByRole("button", { name: "First difference in next video" }));
  // Both directions are available only after stopping on the middle entry.
  expect(
    screen.getByRole("button", { name: "First difference in next video" }).hasAttribute("disabled"),
  ).toBe(false);
  expect(
    screen
      .getByRole("button", { name: "Last difference in previous video" })
      .hasAttribute("disabled"),
  ).toBe(false);
  for (const { stream } of clips) stream.close();
});

describe("video viewer entries", () => {
  const seed = (room: ReturnType<typeof FakeSocket.host>, entry: string, frame: number) => {
    const clock = { frame, playing: false, speedCenti: 100, atUs: 0 };
    room.presenter = { ...room.presenter, ...viewing([list, { entry, clock }]) };
  };
  const tickets = () =>
    FakeSocket.sockets
      .flatMap((socket) => socket.received)
      .flatMap((m) => (m.type === "command" && m.cmd.type === "requestTicket" ? [m.cmd.key] : []));
  /** The backend sends frame `id` on the newest playback socket, and the display refreshes. */
  const showFrame = (id: number) => {
    act(() =>
      sockets.at(-1)?.({ type: "envelope", envelope: { kind: "frame", frame: videoFrame(id) } }),
    );
    flushFrames();
  };
  const mount = async (sent: ClientMessage[], entryId?: string) => {
    render(
      <SessionProvider>
        <Viewer sent={sent} entryId={entryId} />
      </SessionProvider>,
    );
    await act(async () => {});
    return FakeSocket.rooms.get("room-1")!;
  };

  it("asks for the entry it plays, and starts an entry at its first frame once the view names it", async () => {
    const sent: ClientMessage[] = [];
    const room = await mount(sent);
    seed(room, A, 37);
    act(() => room.show(s));
    expect((await slider()).value).toBe("37");
    expect(tickets().at(-1)).toMatchObject({ content: list, entry: A });
    // An entry opened at a frame stays paused there.
    showFrame(37);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();

    // The playlist viewer shows another entry: its position is its own, and none of entry A's goes into it.
    sent.length = 0;
    act(() => room.publish({ ...room.presenter, ...viewing([list, { entry: B }]) }));
    await act(async () => {});
    expect((await slider()).value).toBe("0");
    expect(sent.filter((message) => message.type === "Open")).toEqual([
      { type: "Open", ticket: expect.any(String), data_bytes: expect.any(Number) },
    ]);
    expect(tickets().at(-1)).toMatchObject({ entry: B });
    flushFrames();
    expect(room.presenter.viewers[1]).toEqual({ item: list, pinned: false, entry: B });
  });

  it("plays an ordinary open from its first frame once that is shown", async () => {
    const room = await mount([]);
    act(() => room.show(s));
    expect(await screen.findByRole("button", { name: "Play" })).toBeTruthy();
    showFrame(0);
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("starts an entry chosen again from its first frame, playing at the speed the viewer holds", async () => {
    const sent: ClientMessage[] = [];
    const room = await mount(sent);
    act(() => room.show(s));
    fireEvent.change(await slider(), { target: { value: "37" } });
    setSpeed("2");
    flushFrames();

    act(() => room.publish({ ...room.presenter, ...viewing([list, { entry: B }]) }));
    await act(async () => {});
    expect((await slider()).value).toBe("0");
    // The speed belongs to the viewer: the last one set plays on in whichever entry opens next.
    expect(speed().textContent).toBe("2×");
    setSpeed("3");
    flushFrames();

    // Choosing the first entry again leaves the view without a clock for it, and nothing of its old position is kept.
    sent.length = 0;
    act(() => room.publish({ ...room.presenter, ...viewing([list, { entry: A }]) }));
    await act(async () => {});
    expect((await slider()).value).toBe("0");
    expect(speed().textContent).toBe("3×");
    expect(sent.find((message) => message.type === "Open")).toEqual({
      type: "Open",
      ticket: expect.any(String),
      data_bytes: expect.any(Number),
    });
    showFrame(0);
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("keeps no position for a window that follows, which takes the presenter's clock", async () => {
    const room = FakeSocket.host("watch");
    room.show(s);
    seed(room, A, 12);
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    render(
      <SessionProvider store={new SessionStore({ now: () => 10_000 })}>
        <Viewer sent={[]} />
      </SessionProvider>,
    );
    expect((await slider()).value).toBe("12");
    act(() => room.publish({ ...room.presenter, ...viewing([list, { entry: B }]) }));
    await act(async () => {});
    seed(room, A, 60);
    act(() => room.publish({ ...room.presenter }));
    await act(async () => {});
    expect((await slider()).value).toBe("60");
  });

  it("opens an entry at its first frame once the window stops following, as it kept nothing while it did", async () => {
    const room = FakeSocket.host("explore");
    room.show(s);
    seed(room, A, 12);
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    const sent: ClientMessage[] = [];
    const store = new SessionStore({ now: () => 10_000 });
    const tree = (entryId?: string) => (
      <SessionProvider store={store}>
        <Viewer sent={sent} entryId={entryId} />
      </SessionProvider>
    );
    const view = render(tree());
    expect((await slider()).value).toBe("12");
    act(() => room.publish({ ...room.presenter, ...viewing([list, { entry: B }]) }));
    await act(async () => {});
    // A seek makes the seat explore: the window follows no more.
    fireEvent.change(await slider(), { target: { value: "5" } });
    flushFrames();
    expect(room.seats[1]?.view).toBeTruthy();

    sent.length = 0;
    view.rerender(tree(A));
    await act(async () => {});
    expect((await slider()).value).toBe("0");
    expect(sent.find((message) => message.type === "Open")).toEqual({
      type: "Open",
      ticket: expect.any(String),
      data_bytes: expect.any(Number),
    });
  });

  it("does not resume a position that was kept for another entry", async () => {
    const sent: ClientMessage[] = [];
    const room = await mount(sent, A);
    // The view holds a clock for entry B while the viewer shows A: it is B's, not A's.
    seed(room, B, 55);
    act(() => room.show(s));
    expect((await slider()).value).toBe("0");
    expect(sent[0]).toEqual({
      type: "Open",
      ticket: expect.any(String),
      data_bytes: expect.any(Number),
    });
  });

  it("moves a following window to the presenter's new entry without a revoked notice", async () => {
    const room = FakeSocket.host("watch");
    room.show(s);
    seed(room, A, 12);
    window.sessionStorage.setItem(
      "ax-devil.credential",
      JSON.stringify({ kind: "join", session: room.id, secret: room.secret }),
    );
    render(
      <SessionProvider store={new SessionStore({ now: () => 10_000 })}>
        <Viewer sent={[]} />
      </SessionProvider>,
    );
    expect((await slider()).value).toBe("12");

    act(() => room.publish({ ...room.presenter, ...viewing([list, { entry: B }]) }));
    await act(async () => {});
    // The backend ends the stream of the entry the presenter left; that is not news to this window.
    act(() => sockets[0]({ type: "closed", code: 4403 }));
    expect((await slider()).value).toBe("0");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(tickets().at(-1)).toMatchObject({ entry: B });
  });
});
