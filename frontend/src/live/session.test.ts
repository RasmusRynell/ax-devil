// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import { CommandRefused, REFUSALS } from "../client/errors";
import type { LiveFeedStatus, LiveOpenedWire } from "../generated/api";
import type { LaneFrame } from "../lanes/contract";
import { catalogDocument, mapBytes, sampleBytes } from "../stream/fakeData";
import { LANE_DEFAULTS } from "../lanes/fakeOpened";
import { videoFrame } from "../playback/fakePlayback";
import { PLAYBACK_PROTOCOL, type ClientMessage, type ServerMessage } from "../stream/protocol";
import { decode, type Incoming } from "../stream/wire";
import { LiveSession } from "./session";

const OVERLAY: LiveOpenedWire["lane"] = { label: "Objects", slot: "overlay", source: 0 };
const PLAIN: LiveOpenedWire["lane"] = { label: "Camera", slot: "camera", source: null };

/** A live session against a fake socket, a fake display refresh and fake timers. */
function rig(lane = OVERLAY) {
  const sent: ClientMessage[] = [];
  const refreshes: (() => void)[] = [];
  const timers: (() => void)[] = [];
  const drawn: { sequenceId: number; lane: LaneFrame | undefined }[] = [];
  let deliver: (incoming: Incoming) => void = () => {};
  let connections = 0;
  const ticket = vi.fn(async () => "ticket");
  const session = new LiveSession({
    ticket,
    release: () => {},
    connect: (onIncoming) => {
      connections++;
      deliver = onIncoming;
      return { send: (message) => sent.push(message), close: () => {} };
    },
    frame: (callback) => {
      refreshes.push(callback);
      return () => void refreshes.splice(refreshes.indexOf(callback) >>> 0, 1);
    },
    after: (timer) => {
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer) >>> 0, 1);
    },
  });
  session.setSurface({
    present: (frame, lanes) => drawn.push({ sequenceId: frame.sequenceId, lane: lanes[0] }),
  });
  const say = (message: ServerMessage) => deliver({ type: "message", message });
  const binary = (bytes: ArrayBuffer) => {
    const incoming = decode(bytes);
    if (incoming?.type !== "envelope") throw new Error("Expected an overlay envelope");
    deliver(incoming);
  };
  const server = {
    say,
    open: () =>
      say({
        type: "LiveOpened",
        protocol: PLAYBACK_PROTOCOL,
        lane,
        lane_defaults: LANE_DEFAULTS,
        catalogs: [],
      }),
    status: (video: LiveFeedStatus, overlay: LiveFeedStatus | null = null, behind = false) =>
      say({ type: "LiveStatus", video, overlay, behind, waiting: false, warnings: [] }),
    /** The overlay lane has loaded, with Standard's document, so what it draws can be told. */
    ready: () => {
      say({
        type: "LaneStatus",
        lane: 0,
        status: {
          status: "Ready",
          bases: ["Time"],
          default_basis: "Time",
          filter: [{ id: "car", label: "Car", default_enabled: true }],
          warnings: [],
          samples: 0,
          data_revision: 1,
          alignment: null,
          mean_sample_bytes: 10,
          ingest: { state: "Complete" },
        },
      });
      say({
        type: "Catalog",
        id: "built-in:standard",
        revision: 1,
        document: catalogDocument(),
        problem: null,
      });
    },
    frame: (id: number, bitmap?: ImageBitmap) => {
      const frame = { ...videoFrame(id), bitmap };
      deliver({ type: "envelope", envelope: { kind: "frame", frame } });
    },
    sample: (sample: number) => binary(sampleBytes({ sample })),
    map: (first: number, sample: number) => binary(mapBytes({ first, cells: [sample] })),
    events: (count: number) =>
      say({
        type: "LiveEvents",
        frame: 1,
        samples: [
          {
            time_us: 1_700_000_000_000_000,
            events: Array.from({ length: count }, (_, i) => ({
              kind: "rename" as const,
              label: `Rename ${i} → ${i + 1}`,
              entities: [String(i), String(i + 1)],
            })),
          },
        ],
      }),
    drop: (code = 1006) => deliver({ type: "closed", code }),
  };
  /** One display refresh. */
  const refresh = () => refreshes.splice(0).forEach((callback) => callback());
  const expire = () => timers.splice(0).forEach((run) => run());
  return { session, server, sent, drawn, refresh, expire, ticket, connections: () => connections };
}

async function setup(lane = OVERLAY) {
  const live = rig(lane);
  live.session.start();
  await Promise.resolve();
  live.server.open();
  return live;
}

const live = (sent: ClientMessage[]) => sent.filter((message) => message.type === "Live");

describe("live session", () => {
  it("connects only when started and releases a waiting picture on close", async () => {
    const { session, server, sent, ticket, refresh, expire, drawn } = rig();
    expect(ticket).not.toHaveBeenCalled();
    session.start();
    await Promise.resolve();
    expect(sent[0]).toMatchObject({ type: "Open", ticket: "ticket" });
    server.open();
    server.ready();
    const close = vi.fn();
    server.frame(1, { close, height: 1, width: 1 });
    refresh();
    session.close();
    expire();
    refresh();
    expect(close).toHaveBeenCalledOnce();
    expect(drawn).toEqual([]);
    expect(sent.at(-1)).toEqual({ type: "Close" });
  });

  it("reports each feed as the backend says and publishes nothing for a repeat", async () => {
    const { session, server } = await setup();
    const states: LiveFeedStatus[] = [];
    session.subscribe(() => states.push(session.getSnapshot().video));
    server.status({ status: "Live" }, { status: "Connecting" });
    server.status({ status: "Live" }, { status: "Connecting" });
    server.status(
      { status: "Reconnecting", attempt: 2, reason: "Unreachable" },
      { status: "Failed", reason: "BrokerBadCredentials" },
      true,
    );
    expect(states).toEqual([
      { status: "Live" },
      { status: "Reconnecting", attempt: 2, reason: "Unreachable" },
    ]);
    const view = session.getSnapshot();
    expect(view.overlay).toEqual({ status: "Failed", reason: "BrokerBadCredentials" });
    expect(view.behind).toBe(true);
  });

  it("gives a resumed frame its own wait for the overlay and draws without it after the deadline", async () => {
    const { session, server, refresh, drawn, expire } = await setup();
    server.ready();
    server.frame(1);
    refresh();
    session.pause();
    expire();
    session.resume();

    // The deadline for discarded frame 1 must not make frame 2 skip its map.
    server.sample(0);
    server.frame(2);
    refresh();
    expect(drawn).toEqual([]);
    server.map(2, 0);
    refresh();
    expect(drawn[0]).toMatchObject({ sequenceId: 2, lane: { sample: 0 } });

    // A newer frame is already waiting when the next mapped frame draws.
    server.frame(3);
    server.map(3, 0);
    server.frame(4);
    refresh();
    expect(drawn.map(({ sequenceId }) => sequenceId)).toEqual([2, 3]);
    expire();
    refresh();
    expect(drawn[2]).toEqual({ sequenceId: 4, lane: undefined });
  });

  it("keeps paused filter and catalog redraws usable after timing changes", async () => {
    const { session, server, refresh, drawn } = await setup();
    server.ready();
    server.sample(0);
    server.frame(20);
    server.map(20, 0);
    refresh();
    const original = drawn.at(-1)!.lane!;
    session.pause();
    session.setLane(0, { tolerance_ms: 100 });
    session.setLane(0, { filter: { car: false }, hidden: 1 });
    expect(drawn.at(-1)!.lane!.classMask.enabled[0]).toBe(0);
    expect(drawn.at(-1)!.lane!.hidden).toBe(1);
    session.setLane(0, { catalog: "built-in:minimal" });
    server.say({
      type: "Catalog",
      id: "built-in:minimal",
      revision: 1,
      document: catalogDocument("minimal"),
      problem: null,
    });
    expect(drawn.at(-1)!.lane!.catalog).not.toBe(original.catalog);
    expect(drawn.at(-1)!.lane!.columns).toBe(original.columns);
    expect(drawn.every((frame) => frame.sequenceId === 20)).toBe(true);
    session.close();
  });

  it("draws a plain lane's frames at once, the newest of those that arrived", async () => {
    const { server, refresh, drawn } = await setup(PLAIN);
    server.frame(1);
    server.frame(2);
    refresh();
    expect(drawn.map(({ sequenceId }) => sequenceId)).toEqual([2]);
  });

  it("keeps the newest entries of the Events list, counts what it dropped and marks gaps", async () => {
    const { session, server } = await setup();
    // Nothing shows the list, and it records all the same.
    server.events(1_002);
    server.say({ type: "LiveGap", time_us: 1_700_000_000_500_000 });
    const { entries, dropped } = session.events.getSnapshot();
    expect(dropped).toBeGreaterThan(0);
    expect(entries.length + dropped).toBe(1_003);
    expect(entries[0].label).toBe(`Rename ${dropped} → ${dropped + 1}`);
    expect(entries.at(-2)?.label).toBe("Rename 1001 → 1002");
    expect(entries.at(-1)?.kind).toBe("gap");
  });

  it("pauses without dropping events or the connection, and resumes from the next frame", async () => {
    const { session, server, sent, refresh, drawn } = await setup(PLAIN);
    server.frame(1);
    refresh();
    session.pause();
    expect(live(sent)).toEqual([{ type: "Live", action: "pause" }]);
    expect(session.getSnapshot().paused).toBe(true);
    // What was on its way when the pause was asked for does not change the picture; events still count.
    server.frame(2);
    server.events(2);
    refresh();
    expect(drawn.map(({ sequenceId }) => sequenceId)).toEqual([1]);
    expect(session.events.getSnapshot().entries).toHaveLength(2);
    session.resume();
    expect(live(sent).at(-1)).toEqual({ type: "Live", action: "resume" });
    server.frame(3);
    refresh();
    expect(drawn.map(({ sequenceId }) => sequenceId)).toEqual([1, 3]);
    expect(session.getSnapshot().paused).toBe(false);
  });

  it("shows recovered frames after a retry that follows a pause", async () => {
    const { session, server, sent, refresh, drawn } = await setup(PLAIN);
    session.pause();
    session.retry();
    expect(session.getSnapshot().paused).toBe(false);
    session.resume();
    expect(live(sent).map(({ action }) => action)).toEqual(["pause", "retry"]);
    server.frame(2);
    refresh();
    expect(drawn.map(({ sequenceId }) => sequenceId)).toEqual([2]);
  });

  it("shows frames again, without a message, when the window begins following a presenter", async () => {
    const { session, server, sent, refresh, drawn } = await setup(PLAIN);
    session.pause();
    session.follow();
    expect(session.getSnapshot().paused).toBe(false);
    expect(live(sent)).toEqual([{ type: "Live", action: "pause" }]);
    server.frame(2);
    refresh();
    expect(drawn.map(({ sequenceId }) => sequenceId)).toEqual([2]);
  });

  it("reopens a lost socket with the Events list kept, and ends for good when access is withdrawn", async () => {
    const { session, server, refresh, expire, connections } = await setup();
    server.frame(1);
    server.events(2);
    refresh();
    server.drop();
    expect(session.getSnapshot().status).toBe("reconnecting");
    expire();
    await Promise.resolve();
    expect(connections()).toBe(2);
    server.open();
    server.frame(1);
    refresh();
    // The re-opened stream can show the same frame number before sending any events.
    expect(session.getSnapshot().shown?.sequenceId).toBe(1);
    const { entries, generation } = session.events.getSnapshot();
    expect(entries).toHaveLength(2);
    expect(entries[0].generation).toBeLessThan(generation);
    server.drop(4403);
    expire();
    await Promise.resolve();
    expect(session.getSnapshot().status).toBe("failed");
    expect(connections()).toBe(2);
  });

  it("fails without retrying when the backend refuses a ticket", async () => {
    const { session, ticket, expire, connections } = rig();
    ticket.mockRejectedValueOnce(new CommandRefused("NotAllowed"));
    session.start();
    await Promise.resolve();
    expire();
    await Promise.resolve();
    expect(session.getSnapshot().status).toBe("failed");
    expect(session.getSnapshot().failure?.reason).toBe(REFUSALS.NotAllowed);
    expect(connections()).toBe(0);
  });
});
