import { scopeOf } from "../client/commands";
import type { LaneReaderInfo, ReaderKind } from "../generated/api";
import {
  BusRefusal,
  count,
  grantsOf,
  isRecord,
  lanesOf,
  MOST_LANE_OPTIONS_BYTES,
  MOST_SETTINGS_BYTES,
  MOST_TASK_OPTIONS_BYTES,
  MOST_VIEW_STATE_BYTES,
  optionsOf,
  parsePickOptions,
  parseReadOptions,
  parseWatchTargets,
  refuse,
  sizeOf,
  text,
  VALID_STATE_KEY,
  type Binding,
  type BusHost,
  type BusSource,
  type Playhead,
  type TaskRun,
  type ViewerSet,
} from "./busProtocol";
import { isViewSetting, viewName, type PluginView } from "./listing";

/** How often a changing playhead is told to a view, at most. */
const PLAYHEAD_MS = 33;

/** Bus calls refused unconditionally in a read-only Guest session. */
const READONLY_REFUSED = new Set([
  "lanes.set",
  "task.run",
  "state.set",
  "settings.set",
  "files.pick",
  "scenes.read",
  "sources.start",
  "sources.addLive",
]);

const whenAborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_done, fail) =>
    signal.addEventListener("abort", () => fail(new Error("cancelled")), { once: true }),
  );

/** A way a view speaks to the host over its port, until it is closed. */
export interface Bus {
  port: MessagePort;
  /** Binds the view to `binding`, or tells it of a change in what it is bound to; a new viewer, item or entry is a new epoch. */
  rebind(binding: Binding): void;
  /** Tells the view where the bound viewer is; only the latest is kept while one waits. */
  playhead(playhead: Playhead): void;
  /** Pushes the workspace's resolved media sources when they change. */
  sources(list: readonly BusSource[]): void;
  command(id: string): void;
  close(): void;
}

/**
 * The bus of one view over one `MessageChannel`. The view sends `{type: "call", id, call, epoch, args}` and gets
 * `{type: "reply", id, ok, value | error, reason}`; it sends `{type: "key", key, epoch}` for a key it did not handle. The
 * host sends `context`, `playhead`, `command` and (for a running task) `progress` events, each `{type, ...}`.
 * A call whose epoch is not the one of the last `context` is answered `stale` and reaches nothing; a `key` of another
 * epoch is dropped, as it has no reply. The one table of calls is `calls` below.
 */
export function createBus(plugin: PluginView, host: BusHost): Bus {
  const channel = new MessageChannel();
  const name = viewName(plugin);
  const hostPort = channel.port1;
  const ownCommands = new Set(plugin.commands.map(({ id }) => id));
  const running = new Map<number, AbortController>();
  /** The slots of the lanes this view set, which its later lanes may read before the viewer lists them. */
  const derived = new Set<string>();
  let bound: Binding | null = null;
  let epoch = 0;
  let closed = false;
  let waiting: Playhead | null = null;
  let told = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unwatchScenes: (() => void) | null = null;
  let sceneTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSourcesJson = "";
  let sceneTold = 0;
  const pendingScenes = new Map<
    string,
    { item: string; slot: string; entities: readonly unknown[] }
  >();
  let picking = false;
  let stateInFlight = false;
  let inFlightState: Record<string, unknown> | null = null;
  let pendingState: {
    binding: Binding;
    values: Record<string, unknown>;
    waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>;
  } | null = null;

  /** Effective state including any in-flight and queued local writes. */
  const overlayState = (base: Record<string, unknown> | undefined): Record<string, unknown> => {
    const merged: Record<string, unknown> = { ...base };
    for (const patch of [inFlightState, pendingState?.values]) {
      if (!patch) continue;
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete merged[key];
        else merged[key] = value;
      }
    }
    return merged;
  };

  const flushState = async () => {
    if (stateInFlight) return;
    stateInFlight = true;
    try {
      while (pendingState && !closed) {
        const batch = pendingState;
        pendingState = null;
        inFlightState = batch.values;
        try {
          await host.setState(batch.binding, plugin.plugin, batch.values);
          batch.waiters.forEach(({ resolve }) => resolve());
        } catch (error) {
          batch.waiters.forEach(({ reject }) => reject(error));
        } finally {
          if (inFlightState === batch.values) inFlightState = null;
        }
      }
    } finally {
      stateInFlight = false;
    }
  };

  const send = (message: Record<string, unknown>, transfer?: Transferable[]) => {
    if (!closed) hostPort.postMessage(message, transfer ?? []);
  };
  const flushScenes = () => {
    sceneTimer = undefined;
    if (pendingScenes.size === 0) return;
    sceneTold = Date.now();
    for (const next of pendingScenes.values()) {
      send({ type: "scene", item: next.item, slot: next.slot, entities: next.entities });
    }
    pendingScenes.clear();
  };
  const stopWatchingScenes = () => {
    unwatchScenes?.();
    unwatchScenes = null;
    clearTimeout(sceneTimer);
    sceneTimer = undefined;
    pendingScenes.clear();
  };
  const reader = (id: unknown, kind: ReaderKind): LaneReaderInfo => {
    const found = plugin.readers.find((candidate) => candidate.id === id);
    return found?.kind === kind
      ? found
      : refuse("refused", `This plugin has no ${kind} ${String(id)}`);
  };
  /** The binding a call acts on: the one the call's epoch named, with a viewer. */
  const viewer = (): Binding & { item: string; entry: string } => {
    if (bound?.item == null || bound.entry == null) return refuse("no_viewer", "No viewer");
    return bound as Binding & { item: string; entry: string };
  };
  /** Slots of this plugin's lanes are `<plugin>.<name>`, so a plugin cannot reach a lane of the entry or of another plugin. */
  const ownSlot = (value: unknown): string => {
    const name = text(value, "slot");
    return name.startsWith(`${plugin.plugin}.`)
      ? name
      : refuse("refused", "Not a slot of this plugin");
  };

  const calls: Record<
    string,
    (args: Record<string, unknown>, id: number, signal: AbortSignal) => unknown
  > = {
    "viewer.set": (args) => {
      const { frame, playing, select, capture } = args;
      if (
        bound?.canControlView === false &&
        (frame !== undefined || playing !== undefined || select !== undefined)
      )
        refuse("refused", "Read-only session");
      const now = viewer();
      const set: ViewerSet = {};
      if (frame !== undefined) set.frame = count(frame, "frame");
      if (playing !== undefined) set.playing = playing === true;
      if (capture !== undefined) set.capture = capture === true;
      if (select !== undefined)
        set.select =
          select === null
            ? null
            : isRecord(select)
              ? {
                  slot: text(select.slot, "select.slot"),
                  entity: text(select.entity, "select.entity"),
                }
              : refuse("invalid", "select is an object or null");
      if (!host.viewerSet(now, set)) refuse("no_viewer", "No viewer");
      return undefined;
    },
    "scenes.read": (args, _id, signal) => {
      const now = viewer();
      return host.readScenes(
        now,
        text(args.slot, "slot"),
        count(args.from, "from"),
        count(args.count, "count"),
        signal,
      );
    },
    "lanes.set": async (args) => {
      const now = viewer();
      const target = ownSlot(args.slot);
      if (args.remove === true) {
        await host.setLane(now, target, null);
        derived.delete(target);
        return undefined;
      }
      const deriver = reader(args.handler, "derived_lane");
      const lanes = lanesOf(args.lanes);
      const known = new Set([...now.lanes.map(({ slot }) => slot), ...derived]);
      const unknown = Object.values(lanes).find((slot) => !known.has(slot));
      if (unknown !== undefined) refuse("unknown_slot", `No lane ${unknown} to read`);
      await host.setLane(now, target, {
        label: text(args.label, "label"),
        handler: deriver.id,
        options: optionsOf(args.options, deriver, MOST_LANE_OPTIONS_BYTES),
        lanes,
        video: deriver.video,
      });
      derived.add(target);
      return undefined;
    },
    "task.run": async (args, id, signal) => {
      const task = reader(args.handler, "task");
      const needsViewer = task.lanes.length > 0 || task.video;
      const now = needsViewer ? viewer() : bound;
      if (!now) return refuse("stale", "The view is bound to something else");
      const lanes = args.lanes === undefined ? {} : lanesOf(args.lanes);
      const options = optionsOf(args.options, task, MOST_TASK_OPTIONS_BYTES);
      const grants = grantsOf(args.grants, task, options);
      const run: TaskRun = {
        handler: task.id,
        lanes,
        options,
        ...(grants ? { grants } : {}),
      };
      return await host.runTask(
        now,
        run,
        (progress) => send({ type: "progress", id, ...progress }),
        signal,
      );
    },
    "state.set": (args) => {
      const now = bound;
      if (!now) return refuse("stale", "The view is bound to something else");
      const values = args.values;
      if (!isRecord(values)) return refuse("invalid", "values is an object");
      for (const key of Object.keys(values)) {
        if (!VALID_STATE_KEY.test(key)) return refuse("invalid", `Invalid state key ${key}`);
      }
      const merged = overlayState(now.state);
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete merged[key];
        else merged[key] = value;
      }
      if (sizeOf(merged) > MOST_VIEW_STATE_BYTES)
        return refuse("too_large", "view state is too large");
      return new Promise<void>((resolve, reject) => {
        const next = pendingState ?? (pendingState = { binding: now, values: {}, waiters: [] });
        Object.assign(next.values, values);
        next.waiters.push({ resolve, reject });
        void flushState();
      });
    },
    "settings.set": (args) => {
      const values = args.values;
      if (!isRecord(values)) return refuse("invalid", "values is an object");
      if (sizeOf(values) > MOST_SETTINGS_BYTES)
        return refuse("too_large", "settings patch is too large");
      for (const key of Object.keys(values)) {
        const field = plugin.settingFields.find((candidate) => candidate.key === key);
        if (!field) return refuse("invalid", `Unknown setting ${key}`);
        if (!isViewSetting(field))
          return refuse("refused", `Setting ${key} cannot be changed by a view`);
      }
      return host.setSettings(plugin.plugin, values);
    },
    "files.pick": async (args, _id, signal) => {
      if (picking) refuse("refused", "A file picker is already open");
      const options = parsePickOptions(args);
      picking = true;
      try {
        return await host.pickFile(plugin.plugin, options, signal);
      } finally {
        picking = false;
      }
    },
    "files.grants": async (_args, _id, signal) => [
      ...(await host.listGrants(plugin.plugin, signal)),
    ],
    "files.list": (args, _id, signal) => {
      const grant = text(args.grant, "grant");
      const path = args.path === undefined ? undefined : text(args.path, "path");
      return host.listGrant(plugin.plugin, grant, path, args.recursive === true, signal);
    },
    "files.read": (args, _id, signal) =>
      host.readGrant(plugin.plugin, parseReadOptions(args), signal),
    "sources.list": () => [...host.listSources()],
    "sources.start": (args) => host.startSource(text(args.item, "item")),
    "sources.addLive": () => host.addLiveSource(),
    "source.snapshot": (args, _id, signal) => {
      const item = text(args.item, "item");
      const entry = args.entry === undefined ? undefined : text(args.entry, "entry");
      return host.snapshotSource(item, entry, signal);
    },
    "entity.snapshot": (args, _id, signal) => {
      const item = text(args.item, "item");
      const entry = args.entry === undefined ? undefined : text(args.entry, "entry");
      const entity = text(args.entity, "entity");
      const slot = args.slot === undefined ? undefined : text(args.slot, "slot");
      return host.entitySnapshot(item, entry, entity, slot, signal);
    },
    "scenes.watch": (args) => {
      const targets = parseWatchTargets(args);
      stopWatchingScenes();
      if (targets.length === 0) return undefined;
      unwatchScenes = host.watchScenes(
        targets,
        (item, slot, entities) => {
          pendingScenes.set(`${item}\0${slot}`, { item, slot, entities });
          if (sceneTimer === undefined) {
            sceneTimer = setTimeout(flushScenes, Math.max(0, sceneTold + PLAYHEAD_MS - Date.now()));
          }
        },
        (item, revision) => {
          send({ type: "snapshots", item, revision });
        },
      );
      return undefined;
    },
  };

  const answer = async (call: Record<string, unknown>) => {
    const id = call.id;
    if (typeof id !== "number") return;
    const reply = (fields: Record<string, unknown>, transfer?: Transferable[]) =>
      send({ type: "reply", id, ...fields }, transfer);
    const controller = new AbortController();
    try {
      // A cancel only ends a call of this view, so it lands nothing on a later binding and needs no epoch.
      if (call.call === "cancel") {
        const args = isRecord(call.args) ? call.args : {};
        running.get(count(args.id, "id"))?.abort();
        return reply({ ok: true });
      }
      if (bound === null || call.epoch !== epoch)
        return refuse("stale", "The view is bound to something else");
      const handle = typeof call.call === "string" ? calls[call.call] : undefined;
      if (!handle) return refuse("unknown_call", `No call ${String(call.call)}`);
      if (bound.readonly && READONLY_REFUSED.has(call.call as string))
        return refuse("refused", "Read-only session");
      const args = call.args === undefined ? {} : call.args;
      if (!isRecord(args)) return refuse("invalid", "args is an object");
      running.set(id, controller);
      // A call that cannot be interrupted itself still ends at its cancel; a change already sent is not undone.
      const value = await Promise.race([
        handle(args, id, controller.signal),
        whenAborted(controller.signal),
      ]);
      const transfer =
        isRecord(value) && value.bytes instanceof ArrayBuffer ? [value.bytes] : undefined;
      reply({ ok: true, value }, transfer);
    } catch (error) {
      if (error instanceof BusRefusal)
        reply({ ok: false, error: error.code, reason: error.message });
      else if (controller.signal.aborted) reply({ ok: false, error: "cancelled" });
      else
        reply({
          ok: false,
          error: "failed",
          reason: error instanceof Error ? error.message : String(error),
        });
    } finally {
      running.delete(id);
    }
  };

  hostPort.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!isRecord(data)) return;
    if (data.type === "call") void answer(data);
    else if (
      data.type === "key" &&
      typeof data.key === "string" &&
      bound !== null &&
      epoch === data.epoch
    )
      host.runKey(bound, data.key, (id) => ownCommands.has(id) || scopeOf(id) === "view");
  };

  const flush = () => {
    timer = undefined;
    if (!waiting) return;
    const { frame, timeUs, playing } = waiting;
    waiting = null;
    told = Date.now();
    send({ type: "playhead", frame, time: timeUs, playing });
  };

  const bus: Bus = {
    port: channel.port2,
    rebind(binding) {
      const workspaceChanged = (bound?.workspaceEpoch ?? 0) !== (binding.workspaceEpoch ?? 0);
      if (
        workspaceChanged ||
        bound?.viewer !== binding.viewer ||
        bound.item !== binding.item ||
        bound.entry !== binding.entry
      ) {
        epoch += 1;
        derived.clear();
        if (workspaceChanged) {
          stopWatchingScenes();
          inFlightState = null;
          if (pendingState) {
            const stale = new BusRefusal("stale", "The workspace changed");
            pendingState.waiters.forEach(({ reject }) => reject(stale));
            pendingState = null;
          }
        }
      }
      bound = binding;
      const { item, entry, lanes, selection, theme, video, settings, state } = binding;
      send({
        type: "context",
        epoch,
        item,
        entry,
        lanes,
        selection,
        theme,
        video,
        settings: settings ?? {},
        state: overlayState(state),
        readonly: Boolean(binding.readonly),
      });
      // A command run while the view was still opening reaches it once it has its context.
      for (const id of queued.get(name) ?? []) bus.command(id);
      queued.delete(name);
    },
    playhead(playhead) {
      waiting = playhead;
      if (timer === undefined)
        timer = setTimeout(flush, Math.max(0, told + PLAYHEAD_MS - Date.now()));
    },
    sources(list) {
      const json = JSON.stringify(list);
      if (json === lastSourcesJson) return;
      lastSourcesJson = json;
      send({ type: "sources", sources: [...list] });
    },
    command: (id) => send({ type: "command", id }),
    close() {
      closed = true;
      clearTimeout(timer);
      stopWatchingScenes();
      if (pendingState) {
        const cancelled = new BusRefusal("cancelled", "The view closed");
        pendingState.waiters.forEach(({ reject }) => reject(cancelled));
        pendingState = null;
      }
      running.forEach((controller) => controller.abort());
      hostPort.close();
      alive.get(name)?.delete(bus);
    },
  };
  const open = alive.get(name) ?? new Set<Bus>();
  open.add(bus);
  alive.set(name, open);
  return bus;
}

/** The open buses by view name, `<plugin id>.<view id>`. */
const alive = new Map<string, Set<Bus>>();
/** Commands run on a view that is not open yet, by view name, until its bus has its first context. */
const queued = new Map<string, string[]>();

/** Tells the command `commandId` to the open views named `viewId`; whether any was open. */
export function deliverCommand(viewId: string, commandId: string): boolean {
  const buses = [...(alive.get(viewId) ?? [])];
  buses.forEach((bus) => bus.command(commandId));
  return buses.length > 0;
}

/** Tells the command now if the view is open, else when it opens: for a view the command has just revealed. */
export function deliverWhenOpen(viewId: string, commandId: string): void {
  if (!deliverCommand(viewId, commandId)) queued.set(viewId, [commandId]);
}

/**
 * The `load` handler of a view's frame. The first load makes the bus and gives the frame its port; a later one means
 * the view left its page, which ends the bus and calls `onLeft`: whatever page is there now is not the view.
 */
export function onFrameLoad(
  make: () => Bus,
  give: (port: MessagePort) => void,
  onLeft: () => void,
): () => void {
  let bus: Bus | null = null;
  return () => {
    if (bus) {
      bus.close();
      onLeft();
      return;
    }
    bus = make();
    give(bus.port);
  };
}
