import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ItemState } from "../generated/api";
import { registerSceneSource, type BusEntity } from "../viewer/sceneSources";
import { createBus, type Bus } from "./bus";
import type { Binding, BusHost, BusSource } from "./busProtocol";
import { fetchSourceSnapshot } from "./busSources";
import type { PluginView } from "./listing";

const plugin: PluginView = {
  plugin: "acme",
  view: { id: "map", title: "Map", place: "sidebar", url: "/views/t/index.html" },
  readers: [],
  commands: [],
  settingFields: [],
  settings: {},
};

const binding: Binding = {
  viewer: null,
  item: null,
  entry: null,
  lanes: [],
  selection: null,
  theme: "dark",
};

const buses: Bus[] = [];
afterEach(() => buses.splice(0).forEach((bus) => bus.close()));

function openBus(
  overrides: Partial<
    Pick<
      BusHost,
      | "listSources"
      | "startSource"
      | "addLiveSource"
      | "snapshotSource"
      | "entitySnapshot"
      | "watchScenes"
    >
  > = {},
) {
  const host: BusHost = {
    viewerSet: vi.fn<BusHost["viewerSet"]>(() => true),
    readScenes: vi.fn<BusHost["readScenes"]>(() => Promise.resolve("")),
    setLane: vi.fn<BusHost["setLane"]>(() => Promise.resolve()),
    runTask: vi.fn<BusHost["runTask"]>(() => Promise.resolve()),
    runKey: vi.fn<BusHost["runKey"]>(),
    setState: vi.fn<BusHost["setState"]>(() => Promise.resolve()),
    setSettings: vi.fn<BusHost["setSettings"]>((_p, values) => Promise.resolve(values)),
    pickFile: vi.fn<BusHost["pickFile"]>(() => Promise.resolve(null)),
    listGrants: vi.fn<BusHost["listGrants"]>(() => Promise.resolve([])),
    listGrant: vi.fn<BusHost["listGrant"]>(() =>
      Promise.resolve({ entries: [], truncated: false }),
    ),
    readGrant: vi.fn<BusHost["readGrant"]>(() =>
      Promise.resolve({ bytes: new ArrayBuffer(0), totalSize: 0 }),
    ),
    listSources: vi.fn<BusHost["listSources"]>(() => []),
    startSource: vi.fn<BusHost["startSource"]>(() => Promise.resolve()),
    addLiveSource: vi.fn<BusHost["addLiveSource"]>(),
    snapshotSource: vi.fn<BusHost["snapshotSource"]>(() =>
      Promise.resolve({ bytes: new ArrayBuffer(0), mime: "image/jpeg" }),
    ),
    entitySnapshot: vi.fn<BusHost["entitySnapshot"]>(() => Promise.resolve(null)),
    watchScenes: vi.fn<BusHost["watchScenes"]>(() => () => {}),
    ...overrides,
  };
  const bus = createBus(plugin, host);
  buses.push(bus);
  bus.rebind(binding);
  const replies = new Map<number, (reply: Record<string, unknown>) => void>();
  const events: Record<string, unknown>[] = [];
  bus.port.onmessage = ({ data }) => {
    const msg = data as Record<string, unknown>;
    if (msg.type === "reply") replies.get(msg.id as number)?.(msg);
    else events.push(msg);
  };
  let next = 0;
  const call = (name: string, args: unknown = {}, epoch = 1) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = (next += 1);
      replies.set(id, resolve);
      bus.port.postMessage({ type: "call", id, call: name, epoch, args });
    });
  return { bus, call, events };
}

describe("bus media sources and live scene watch", () => {
  it("lists sources, transfers snapshot bytes, watches scenes, and cleans up on close", async () => {
    let pushScene: ((item: string, slot: string, entities: readonly BusEntity[]) => void) | null =
      null;
    let pushSnapshots: ((item: string, revision: number) => void) | null = null;
    const unwatch = vi.fn();
    const { bus, events, call } = openBus({
      listSources: () => [
        {
          item: "cam1",
          entry: "cam1",
          label: "Lobby Q1656",
          kind: "live",
          open: true,
          lanes: [{ slot: "live.0", label: "Scene" }],
        },
      ],
      snapshotSource: async () => ({
        bytes: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
        mime: "image/jpeg",
      }),
      entitySnapshot: async (_item, _entry, entity) =>
        entity === "t1"
          ? {
              bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
              mime: "image/png",
              timestampUs: 1_234_567,
            }
          : null,
      watchScenes: (_targets, onScene, onSnapshots) => {
        pushScene = onScene;
        pushSnapshots = onSnapshots ?? null;
        return unwatch;
      },
    });

    const listed = await call("sources.list");
    expect(listed).toMatchObject({
      ok: true,
      value: [{ item: "cam1", label: "Lobby Q1656", kind: "live", open: true }],
    });

    const snap = await call("source.snapshot", { item: "cam1" });
    expect(snap.ok).toBe(true);
    const snapVal = snap.value as { bytes: ArrayBuffer; mime: string };
    expect(snapVal.mime).toBe("image/jpeg");
    expect(new Uint8Array(snapVal.bytes)).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));

    const entitySnap = await call("entity.snapshot", {
      item: "cam1",
      entity: "t1",
    });
    expect(entitySnap.ok).toBe(true);
    const entityVal = entitySnap.value as {
      bytes: ArrayBuffer;
      mime: string;
      timestampUs: number;
    };
    expect(entityVal.mime).toBe("image/png");
    expect(entityVal.timestampUs).toBe(1_234_567);
    expect(new Uint8Array(entityVal.bytes)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    expect(await call("entity.snapshot", { item: "cam1", entity: "missing" })).toMatchObject({
      ok: true,
      value: null,
    });

    expect(await call("scenes.watch", { sources: "bad" })).toMatchObject({
      ok: false,
      error: "invalid",
    });

    expect(
      await call("scenes.watch", { sources: [{ item: "cam1", slot: "live.0" }] }),
    ).toMatchObject({ ok: true });
    expect(pushScene).not.toBeNull();
    pushScene!("cam1", "live.0", [
      { id: "t1", className: "Human", box: [0.1, 0.2, 0.3, 0.8], score: 0.9, confidence: 0.9 },
    ]);
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "scene",
          item: "cam1",
          slot: "live.0",
          entities: [expect.objectContaining({ id: "t1", className: "Human" })],
        }),
      ),
    );

    pushSnapshots!("cam1", 3);
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "snapshots", item: "cam1", revision: 3 }),
    );

    bus.close();
    expect(unwatch).toHaveBeenCalledOnce();
  });

  it("pushes workspace source list updates and skips unchanged duplicates", async () => {
    const { bus, events } = openBus();
    const list: BusSource[] = [
      {
        item: "cam-1",
        entry: "cam-1",
        label: "Q1656",
        kind: "live",
        open: true,
        lanes: [{ slot: "meta", label: "Scene Metadata" }],
      },
    ];

    bus.sources(list);
    bus.sources(list);
    bus.sources([]);

    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === "sources")).toEqual([
        { type: "sources", sources: list },
        { type: "sources", sources: [] },
      ]),
    );
  });

  it("defaults playlist snapshots to the open viewer's entry before falling back to the first", async () => {
    const urls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }),
      );
    });
    const items = [
      {
        id: "pl-1",
        label: "Runs",
        resolution: {
          status: "Resolved",
          content: {
            kind: "Playlist",
            entries: [{ id: "e1" }, { id: "e2" }],
          },
        },
      },
    ] as unknown as ItemState[];

    try {
      const unregister = registerSceneSource({
        viewer: 1,
        item: "pl-1",
        entry: "e2",
        kind: "video",
        lanes: () => [],
        shownBySlot: () => undefined,
        subscribeShown: () => () => {},
      });
      try {
        await fetchSourceSnapshot(items, "sess-1", "pl-1", undefined, new AbortController().signal);
        expect(urls.at(-1)).toContain("entry=e2");
      } finally {
        unregister();
      }
      await fetchSourceSnapshot(items, "sess-1", "pl-1", undefined, new AbortController().signal);
      expect(urls.at(-1)).toContain("entry=e1");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("forwards sources.start and sources.addLive to the host and refuses them in read-only sessions", async () => {
    const startSource = vi.fn<BusHost["startSource"]>(() => Promise.resolve());
    const addLiveSource = vi.fn<BusHost["addLiveSource"]>();
    const { bus, call } = openBus({ startSource, addLiveSource });

    const started = await call("sources.start", { item: "live-1" });
    expect(started.ok).toBe(true);
    expect(startSource).toHaveBeenCalledWith("live-1");

    const added = await call("sources.addLive", {});
    expect(added.ok).toBe(true);
    expect(addLiveSource).toHaveBeenCalledTimes(1);

    bus.rebind({ ...binding, readonly: true });
    expect(await call("sources.start", { item: "live-1" })).toMatchObject({
      ok: false,
      error: "refused",
    });
    expect(await call("sources.addLive", {})).toMatchObject({
      ok: false,
      error: "refused",
    });
  });
});
