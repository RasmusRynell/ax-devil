import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { LaneReaderInfo } from "../generated/api";
import { createBus, deliverCommand, onFrameLoad, type Bus } from "./bus";
import {
  BusRefusal,
  MOST_GRANT_READ_BYTES,
  MOST_SETTINGS_BYTES,
  MOST_VIEW_STATE_BYTES,
  type Binding,
  type BusHost,
} from "./busProtocol";
import { visibleSettings, type PluginView } from "./listing";

const options = (kind: "File" | "Folder" | "Text") => [
  {
    key: "out",
    label: "Out",
    kind: kind === "File" ? { kind, extensions: [] } : { kind },
    required: false,
  },
];
const reader = (
  id: string,
  kind: "derived_lane" | "task",
  form = options("Text"),
): LaneReaderInfo => ({
  id,
  kind,
  name: id,
  lanes: [["a", "A"]],
  video: false,
  options: form,
});
const plugin: PluginView = {
  plugin: "acme",
  view: { id: "review", title: "Review", place: "sidebar", url: "/views/t/index.html" },
  readers: [
    reader("acme_iou", "derived_lane"),
    reader("paths", "derived_lane", options("Folder")),
    reader("coco", "task", options("File")),
    reader("plain", "task"),
    {
      id: "viewerless",
      kind: "task",
      name: "viewerless",
      lanes: [],
      video: false,
      options: options("Folder"),
    },
  ],
  commands: [{ id: "acme.export", title: "Export", on: "lane", runs: "plain" }],
  settingFields: [
    {
      key: "mode",
      label: "Mode",
      kind: { kind: "Choice", choices: ["2d", "3d"] },
      required: false,
      default: "3d",
    },
    { key: "size", label: "Size", kind: { kind: "Integer", min: 1n }, required: false, default: 2 },
    { key: "root", label: "Root", kind: { kind: "Folder" }, required: false },
    {
      key: "weights",
      label: "Weights",
      kind: { kind: "File", extensions: ["bin"] },
      required: false,
    },
  ],
  settings: { mode: "3d", size: 2 },
};
const binding = (item = "i"): Binding => ({
  viewer: 1,
  item,
  entry: "e",
  lanes: [{ slot: "x", label: "X", basis: null, complete: true }],
  selection: null,
  theme: "dark",
});

const buses: Bus[] = [];
afterEach(() => buses.splice(0).forEach((bus) => bus.close()));

/** A bus bound once (epoch 1), and a way for the view to call it. */
function open(
  runTask: BusHost["runTask"] = () => Promise.resolve(),
  overrides: Partial<
    Pick<BusHost, "setState" | "setSettings" | "pickFile" | "listGrant" | "readGrant">
  > = {},
) {
  const host = {
    viewerSet: vi.fn<BusHost["viewerSet"]>(() => true),
    readScenes: vi.fn<BusHost["readScenes"]>(() => Promise.resolve("")),
    setLane: vi.fn<BusHost["setLane"]>(() => Promise.resolve()),
    runTask: vi.fn<BusHost["runTask"]>(runTask),
    runKey: vi.fn<BusHost["runKey"]>(),
    setState: vi.fn<BusHost["setState"]>(overrides.setState ?? (() => Promise.resolve())),
    setSettings: vi.fn<BusHost["setSettings"]>(
      overrides.setSettings ?? ((_p, values) => Promise.resolve(values)),
    ),
    pickFile: vi.fn<BusHost["pickFile"]>(overrides.pickFile ?? (() => Promise.resolve(null))),
    listGrants: vi.fn<BusHost["listGrants"]>(() => Promise.resolve([])),
    listGrant: vi.fn<BusHost["listGrant"]>(
      overrides.listGrant ?? (() => Promise.resolve({ entries: [], truncated: false })),
    ),
    readGrant: vi.fn<BusHost["readGrant"]>(
      overrides.readGrant ?? (() => Promise.resolve({ bytes: new ArrayBuffer(0), totalSize: 0 })),
    ),
    listSources: vi.fn<BusHost["listSources"]>(() => []),
    startSource: vi.fn<BusHost["startSource"]>(() => Promise.resolve()),
    addLiveSource: vi.fn<BusHost["addLiveSource"]>(),
    snapshotSource: vi.fn<BusHost["snapshotSource"]>(() =>
      Promise.resolve({ bytes: new ArrayBuffer(0), mime: "image/jpeg" }),
    ),
    entitySnapshot: vi.fn<BusHost["entitySnapshot"]>(() => Promise.resolve(null)),
    watchScenes: vi.fn<BusHost["watchScenes"]>(() => () => {}),
  };
  const bus = createBus(plugin, host);
  buses.push(bus);
  bus.rebind(binding());
  const replies = new Map<number, (reply: Record<string, unknown>) => void>();
  bus.port.onmessage = ({ data }) => replies.get((data as { id: number }).id)?.(data);
  let next = 0;
  const call = (name: string, args: unknown, epoch = 1) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = (next += 1);
      replies.set(id, resolve);
      bus.port.postMessage({ type: "call", id, call: name, epoch, args });
    });
  return { host, bus, call };
}

describe("the bus", () => {
  it("answers a call of another epoch stale and calls nothing", async () => {
    const { host, bus, call } = open();
    bus.rebind(binding("j"));
    const lane = {
      slot: "acme.iou",
      handler: "acme_iou",
      lanes: { a: "x" },
      options: {},
      label: "L",
    };
    expect(await call("lanes.set", lane, 1)).toMatchObject({ ok: false, error: "stale" });
    expect(await call("task.run", { handler: "plain", lanes: {} }, 1)).toMatchObject({
      error: "stale",
    });
    expect(host.setLane).not.toHaveBeenCalled();
    expect(host.runTask).not.toHaveBeenCalled();
    expect(await call("lanes.set", lane, 2)).toMatchObject({ ok: true });
    expect(host.setLane).toHaveBeenCalledOnce();
  });

  it("lets a view set only its own slots, with its own handlers and no path options", async () => {
    const { host, call } = open();
    const set = (change: object) =>
      call("lanes.set", {
        slot: "acme.iou",
        handler: "acme_iou",
        lanes: {},
        options: {},
        label: "L",
        ...change,
      });
    expect(await set({ slot: "other.iou" })).toMatchObject({ error: "refused" });
    expect(await set({ slot: "video.mp4" })).toMatchObject({ error: "refused" });
    expect(await set({ handler: "theirs" })).toMatchObject({ error: "refused" });
    expect(await set({ handler: "plain" })).toMatchObject({ error: "refused" });
    expect(await set({ handler: "paths", options: { out: "/tmp" } })).toMatchObject({
      error: "refused",
    });
    expect(
      await call("task.run", { handler: "coco", lanes: {}, options: { out: "/tmp" } }),
    ).toMatchObject({
      error: "refused",
    });
    expect(await set({ options: { big: "x".repeat(256 << 10) } })).toMatchObject({
      error: "too_large",
    });
    expect(await call("lanes.set", { slot: "other.iou", remove: true })).toMatchObject({
      error: "refused",
    });
    expect(host.setLane).not.toHaveBeenCalled();
    expect(await set({})).toMatchObject({ ok: true });
    expect(await call("lanes.set", { slot: "acme.iou", remove: true })).toMatchObject({ ok: true });
    expect(host.setLane).toHaveBeenLastCalledWith(expect.anything(), "acme.iou", null);
  });

  it("lets a lane read only a lane the viewer lists or this view set before", async () => {
    const { host, call } = open();
    const set = (slot: string, input: string) =>
      call("lanes.set", { slot, handler: "acme_iou", lanes: { a: input }, label: "L" });
    expect(await set("acme.first", "nowhere")).toMatchObject({ ok: false, error: "unknown_slot" });
    expect(host.setLane).not.toHaveBeenCalled();
    expect(await set("acme.first", "x")).toMatchObject({ ok: true });
    expect(await set("acme.second", "acme.first")).toMatchObject({ ok: true });
    expect(await call("lanes.set", { slot: "acme.first", remove: true })).toMatchObject({
      ok: true,
    });
    expect(await set("acme.third", "acme.first")).toMatchObject({ error: "unknown_slot" });
  });

  it("runs a key only for a view-scope command or the plugin's own", async () => {
    const { host, bus } = open();
    const run = host.runKey;
    bus.port.postMessage({ type: "key", key: "Ctrl+Shift+K", epoch: 1 });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const allowed = run.mock.calls[0][2];
    expect([allowed("zoom-in"), allowed("acme.export")]).toEqual([true, true]);
    expect([allowed("open-workspace"), allowed("settings"), allowed("other.export")]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("runs a key for the viewer the view is bound to and drops one of another epoch", async () => {
    const { host, bus } = open();
    const other = { ...binding("j"), entry: "f" };
    bus.rebind(other);
    bus.port.postMessage({ type: "key", key: "Space", epoch: 1 });
    bus.port.postMessage({ type: "key", key: "Space" });
    bus.port.postMessage({ type: "key", key: "K", epoch: 2 });
    await vi.waitFor(() => expect(host.runKey).toHaveBeenCalledOnce());
    expect(host.runKey).toHaveBeenCalledWith(other, "K", expect.any(Function));
  });

  it("cancels a running task by its call id", async () => {
    const { host, call, bus } = open(
      (_binding, _run, _progress, signal) =>
        new Promise((_done, fail) => signal.addEventListener("abort", () => fail(new Error("x")))),
    );
    const running = call("task.run", { handler: "plain", lanes: {} });
    await vi.waitFor(() => expect(host.runTask).toHaveBeenCalled());
    bus.port.postMessage({ type: "call", id: 99, call: "cancel", args: { id: 1 } });
    expect(await running).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("runs a viewerless task without an open viewer, forwards path grants, and returns its result", async () => {
    const { host, call, bus } = open(() => Promise.resolve({ pose: [1, 2, 3] }));
    bus.rebind({
      viewer: null,
      item: null,
      entry: null,
      lanes: [],
      selection: null,
      theme: "dark",
    });
    expect(await call("task.run", { handler: "plain", lanes: {} }, 2)).toMatchObject({
      ok: false,
      error: "no_viewer",
    });
    expect(
      await call("task.run", { handler: "viewerless", grants: { not_a_path: "g1" } }, 2),
    ).toMatchObject({ ok: false, error: "refused" });
    expect(
      await call("task.run", { handler: "viewerless", grants: { out: "g1" } }, 2),
    ).toMatchObject({
      ok: true,
      value: { pose: [1, 2, 3] },
    });
    expect(host.runTask).toHaveBeenCalledWith(
      expect.objectContaining({ item: null, entry: null }),
      { handler: "viewerless", lanes: {}, options: {}, grants: { out: "g1" } },
      expect.any(Function),
      expect.any(AbortSignal),
    );
  });

  it("ends a lane or scenes call that cannot be interrupted at its cancel", async () => {
    const { host, call, bus } = open();
    host.setLane.mockImplementation(() => new Promise(() => {}));
    host.readScenes.mockImplementation(() => new Promise(() => {}));
    const set = call("lanes.set", {
      slot: "acme.iou",
      handler: "acme_iou",
      lanes: {},
      label: "L",
    });
    const read = call("scenes.read", { slot: "a", from: 0, count: 1 });
    await vi.waitFor(() => expect(host.readScenes).toHaveBeenCalled());
    bus.port.postMessage({ type: "call", id: 98, call: "cancel", args: { id: 1 } });
    bus.port.postMessage({ type: "call", id: 99, call: "cancel", args: { id: 2 } });
    expect(await set).toMatchObject({ ok: false, error: "cancelled" });
    expect(await read).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("filters path settings out of visibleSettings and fills defaults", () => {
    expect(
      visibleSettings(plugin.settingFields, {
        mode: "2d",
        root: "/secret/host/path",
        weights: "/secret/weights.bin",
      }),
    ).toEqual({ mode: "2d", size: 2 });
  });

  it("persists view state without a viewer, validates keys/size, coalesces writes, and rejects stale workspaceEpoch", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { host, bus, call } = open(undefined, {
      setState: async () => {
        await gate;
      },
    });
    bus.rebind({
      viewer: null,
      item: null,
      entry: null,
      lanes: [],
      selection: null,
      theme: "dark",
      workspaceEpoch: 3,
      state: { a: 1 },
    });
    // epoch is now 2 (viewer changed from 1 to null and workspaceEpoch changed from 0 to 3)
    expect(await call("state.set", { values: { "bad key": 1 } }, 2)).toMatchObject({
      ok: false,
      error: "invalid",
    });
    expect(
      await call("state.set", { values: { big: "x".repeat(MOST_VIEW_STATE_BYTES) } }, 2),
    ).toMatchObject({ ok: false, error: "too_large" });

    const first = call("state.set", { values: { a: 2 } }, 2);
    await vi.waitFor(() => expect(host.setState).toHaveBeenCalledTimes(1));
    const second = call("state.set", { values: { b: 3 } }, 2);
    const third = call("state.set", { values: { b: 4, c: null } }, 2);
    // Size check also counts the in-flight batch so concurrent writes cannot bypass the 64 KiB cap.
    expect(
      await call("state.set", { values: { d: "x".repeat(MOST_VIEW_STATE_BYTES - 10) } }, 2),
    ).toMatchObject({ ok: false, error: "too_large" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    expect(await third).toMatchObject({ ok: true });
    expect(host.setState).toHaveBeenCalledTimes(2);
    expect(host.setState).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workspaceEpoch: 3 }),
      "acme",
      { a: 2 },
    );
    expect(host.setState).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ workspaceEpoch: 3 }),
      "acme",
      { b: 4, c: null },
    );

    // Changing workspaceEpoch bumps the bus epoch so old calls are stale.
    bus.rebind({
      viewer: null,
      item: null,
      entry: null,
      lanes: [],
      selection: null,
      theme: "dark",
      workspaceEpoch: 4,
    });
    expect(await call("state.set", { values: { a: 9 } }, 2)).toMatchObject({
      ok: false,
      error: "stale",
    });
  });

  it("checks settings.set against declared non-path fields and size cap", async () => {
    const { host, call } = open();
    expect(await call("settings.set", { values: { root: "/etc" } })).toMatchObject({
      ok: false,
      error: "refused",
    });
    expect(await call("settings.set", { values: { weights: "/a.bin" } })).toMatchObject({
      ok: false,
      error: "refused",
    });
    expect(await call("settings.set", { values: { unknown: 1 } })).toMatchObject({
      ok: false,
      error: "invalid",
    });
    expect(
      await call("settings.set", { values: { mode: "x".repeat(MOST_SETTINGS_BYTES) } }),
    ).toMatchObject({ ok: false, error: "too_large" });
    expect(host.setSettings).not.toHaveBeenCalled();

    expect(await call("settings.set", { values: { mode: "2d", size: null } })).toMatchObject({
      ok: true,
      value: { mode: "2d", size: null },
    });
    expect(host.setSettings).toHaveBeenCalledWith("acme", { mode: "2d", size: null });
  });

  it("validates files.pick, prevents concurrent pickers, and transfers files.read bytes", async () => {
    let releasePick!: (value: { grant: string; kind: "folder"; name: string } | null) => void;
    const { host, call } = open(undefined, {
      pickFile: () =>
        new Promise((resolve) => {
          releasePick = resolve;
        }),
      listGrant: () => Promise.reject(new BusRefusal("not_found", "Grant not found")),
      readGrant: (_plugin, opts) => {
        if (opts.encoding === "utf8") return Promise.resolve({ text: "hello", totalSize: 5 });
        const buf = new Uint8Array([10, 20, 30]).buffer;
        return Promise.resolve({ bytes: buf, totalSize: 3 });
      },
    });

    // Invalid pick arguments are rejected before touching the host.
    expect(await call("files.pick", { mode: "bad" })).toMatchObject({
      ok: false,
      error: "invalid",
    });
    expect(await call("files.pick", { mode: "file", extensions: ["no-dot"] })).toMatchObject({
      ok: false,
      error: "invalid",
    });

    // Only one picker may be open per bus at a time.
    const firstPick = call("files.pick", { mode: "folder", title: "Scan folder" });
    await vi.waitFor(() => expect(host.pickFile).toHaveBeenCalledTimes(1));
    expect(await call("files.pick", { mode: "folder" })).toMatchObject({
      ok: false,
      error: "refused",
    });
    releasePick({ grant: "g1", kind: "folder", name: "scan" });
    expect(await firstPick).toMatchObject({
      ok: true,
      value: { grant: "g1", kind: "folder", name: "scan" },
    });

    // Host BusRefusal codes (like not_found) propagate cleanly.
    expect(await call("files.list", { grant: "missing" })).toMatchObject({
      ok: false,
      error: "not_found",
    });

    // files.read validates length cap and returns binary ArrayBuffer or UTF-8 text.
    expect(
      await call("files.read", { grant: "g1", length: MOST_GRANT_READ_BYTES + 1 }),
    ).toMatchObject({ ok: false, error: "too_large" });
    const bin = await call("files.read", { grant: "g1", path: "a.bin" });
    expect(bin.ok).toBe(true);
    const binVal = bin.value as { bytes: ArrayBuffer; totalSize: number };
    expect(new Uint8Array(binVal.bytes)).toEqual(new Uint8Array([10, 20, 30]));
    expect(binVal.totalSize).toBe(3);

    const txt = await call("files.read", { grant: "g1", path: "a.txt", encoding: "utf8" });
    expect(txt).toMatchObject({ ok: true, value: { text: "hello", totalSize: 5 } });
  });

  it("refuses mutations in a read-only session while keeping reads and Explore viewer control", async () => {
    const { host, bus, call } = open();
    const refused = { ok: false, error: "refused" };
    bus.rebind({ ...binding(), readonly: true, canControlView: false });

    expect(await call("state.set", { values: { a: 1 } })).toMatchObject(refused);
    expect(await call("files.pick", { mode: "file" })).toMatchObject(refused);
    expect(await call("scenes.read", { slot: "x", from: 0, count: 1 })).toMatchObject(refused);
    expect(await call("viewer.set", { frame: 5 })).toMatchObject(refused);
    expect(await call("viewer.set", { capture: true })).toMatchObject({ ok: true });
    expect(await call("files.grants", {})).toMatchObject({ ok: true });
    expect(host.setState).not.toHaveBeenCalled();

    bus.rebind({ ...binding(), readonly: true, canControlView: true });
    expect(await call("viewer.set", { frame: 5, playing: false })).toMatchObject({ ok: true });
    expect(await call("state.set", { values: { a: 1 } })).toMatchObject(refused);

    bus.rebind({ ...binding(), readonly: false, canControlView: false });
    expect(await call("viewer.set", { frame: 5 })).toMatchObject(refused);
  });
});

describe("the frame", () => {
  it("gives its port on the first load and ends the bus when the view left its page", () => {
    const give = vi.fn();
    const left = vi.fn();
    const load = onFrameLoad(
      () => createBus(plugin, { runKey: vi.fn() } as unknown as BusHost),
      give,
      left,
    );
    load();
    expect(give).toHaveBeenCalledOnce();
    expect(deliverCommand("acme.review", "acme.export")).toBe(true);
    load();
    expect(left).toHaveBeenCalledOnce();
    expect(give).toHaveBeenCalledOnce();
    expect(deliverCommand("acme.review", "acme.export")).toBe(false);
  });
});
