import { apiFetch, failWith } from "../client/api";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import { chooseFile, chooseFolder, type PickPath } from "../client/pickPath";
import type {
  DocWire,
  ErrorWire,
  LaneScenesQuery,
  PluginsInfo,
  SessionCommand,
} from "../generated/api";
import type { OpenSource } from "../viewer/sceneSources";
import { pluginViewer, presented } from "./viewer";
import type { Show } from "../viewer/useViewers";
import {
  fetchEntitySnapshot,
  fetchSourceSnapshot,
  listWorkspaceSources,
  readErrorReason,
  refusalFromStatus,
  watchSceneSources,
} from "./busSources";
import { visibleSettings, type Listing, type PluginFrontend } from "./listing";
import { addPluginStyleSheet, pluginRegistry, setPluginTokens } from "./registry";
import { streamTask } from "./tasks";
import {
  PluginRefusal,
  type AmbientMount,
  type MainMount,
  type PlayheadState,
  type PluginContext,
  type Refusal,
  type SidebarMount,
  type VideoMount,
} from "./types";

/** Live host state read on demand by an activated plugin's `PluginContext`. */
export interface HostSnapshot {
  /** True for Guest seats: mutating and Owner-only operations are refused or no-oped. */
  readOnly: boolean;
  listing: Listing;
  command: (cmd: SessionCommand) => Promise<void>;
  doc: DocWire | null;
  sessionId: string | null;
  theme: "dark" | "light";
  run: (id: string, at?: { item?: string; entry?: string; slot?: string }) => void;
  front: OpenSource | undefined;
  show: (item: string, entry?: string, how?: Show) => Promise<void>;
  pickPath: PickPath | undefined;
}

/** Per-plugin runtime bookkeeping owned by `PluginHost`. */
export interface ActivePlugin {
  url: string;
  readOnly: boolean;
  controller: AbortController;
  disposers: (() => void)[];
  settingsListeners: Set<(values: Record<string, unknown>) => void>;
  stateListeners: Set<(values: Record<string, unknown>) => void>;
  themeListeners: Set<(theme: "dark" | "light") => void>;
  workspaceListeners: Set<() => void>;
  playheadListeners: Set<(playhead: PlayheadState | null) => void>;
  lastSettings: Record<string, unknown>;
  lastState: Record<string, unknown>;
}

function refusalFromWire(error: ErrorWire): PluginRefusal {
  const code: Refusal =
    error.code === "ContentNotFound" ||
    error.code === "FileNotFound" ||
    error.code === "UnknownHandler"
      ? "not_found"
      : error.code === "InvalidPath" || error.code === "InvalidRequest"
        ? "invalid"
        : error.code === "FileUnreadable" || error.code === "Forbidden"
          ? "refused"
          : "failed";
  return new PluginRefusal(code, reasonOf(error));
}

function assetBaseOf(frontendUrl: string): string {
  const match = /^(\/plugins\/[^/]+\/)/.exec(frontendUrl);
  return match ? match[1] : "/";
}

function resolveAsset(base: string, relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, "");
  return `${base}${clean}`;
}

/** Aborts an active plugin, runs all registered disposers in reverse order, and clears its registry entries. */
export function disposePlugin(pluginId: string, active: ActivePlugin) {
  active.controller.abort();
  for (let i = active.disposers.length - 1; i >= 0; i -= 1) {
    try {
      active.disposers[i]();
    } catch {
      // One failing disposer must not prevent remaining cleanup.
    }
  }
  active.disposers.length = 0;
  active.settingsListeners.clear();
  active.stateListeners.clear();
  active.themeListeners.clear();
  active.workspaceListeners.clear();
  active.playheadListeners.clear();
  pluginRegistry.clearPlugin(pluginId);
}

/** Creates the `PluginContext` and runtime entry for one frontend plugin activation. */
export function createPluginContext(
  pluginId: string,
  fe: PluginFrontend,
  getLatest: () => HostSnapshot,
): { entry: ActivePlugin; ctx: PluginContext } {
  const controller = new AbortController();
  const disposers: (() => void)[] = [];
  const track = (fn: () => void): (() => void) => {
    if (controller.signal.aborted) {
      fn();
      return () => {};
    }
    let done = false;
    const wrapped = () => {
      if (done) return;
      done = true;
      fn();
    };
    disposers.push(wrapped);
    return wrapped;
  };

  const entry: ActivePlugin = {
    url: fe.url,
    readOnly: getLatest().readOnly,
    controller,
    disposers,
    settingsListeners: new Set(),
    stateListeners: new Set(),
    themeListeners: new Set(),
    workspaceListeners: new Set(),
    playheadListeners: new Set(),
    lastSettings: fe.settings,
    lastState: getLatest().doc?.workspace.view_state?.[pluginId] ?? {},
  };

  const ownerOnly =
    <Args extends unknown[], R>(what: string, fn: (...args: Args) => Promise<R>) =>
    async (...args: Args): Promise<R> => {
      if (getLatest().readOnly) {
        throw new PluginRefusal("refused", `${what} is not available in a shared guest session`);
      }
      return fn(...args);
    };

  const base = assetBaseOf(fe.url);
  const handlerId = (id: string) => (id.includes(".") ? id : `${pluginId}.${id}`);
  const ctx: PluginContext = {
    apiVersion: 1,
    pluginId,
    readOnly: entry.readOnly,
    signal: controller.signal,
    assetUrl: (rel) => resolveAsset(base, rel),
    onDispose: (fn) => {
      if (controller.signal.aborted) fn();
      else disposers.push(fn);
    },
    styles: {
      addSheet: (css) => track(addPluginStyleSheet(pluginId, css)),
      setTokens: (tokens) => track(setPluginTokens(tokens)),
    },
    ui: {
      mount(slot: "sidebar" | "main" | "video" | "ambient", def: unknown): () => void {
        if (controller.signal.aborted) return () => {};
        if (slot === "sidebar")
          return track(pluginRegistry.addSidebar(pluginId, def as SidebarMount));
        if (slot === "main") return track(pluginRegistry.addMain(pluginId, def as MainMount));
        if (slot === "video") return track(pluginRegistry.addVideo(pluginId, def as VideoMount));
        return track(pluginRegistry.addAmbient(pluginId, def as AmbientMount));
      },
    } as PluginContext["ui"],
    commands: {
      register: (def) =>
        controller.signal.aborted || getLatest().readOnly
          ? () => {}
          : track(pluginRegistry.addCommand(pluginId, def)),
      run: (id, at) => {
        if (getLatest().readOnly) return;
        getLatest().run(id, at);
      },
    },
    settings: {
      get: () => {
        const found = getLatest().listing.frontends.find((f) => f.id === pluginId);
        return found ? found.settings : {};
      },
      set: ownerOnly("Changing plugin settings", async (patch) => {
        const response = await apiFetch("/api/plugins/settings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ plugin: pluginId, values: patch, merge: true }),
          signal: controller.signal,
        });
        if (!response.ok) return failWith(response);
        const updated = (await response.json()) as PluginsInfo;
        getLatest().listing.apply(updated);
        const next = updated.plugins.find(
          ({ status }) => status.state === "loaded" && status.id === pluginId,
        );
        return next?.status.state === "loaded"
          ? visibleSettings(next.status.settings, next.status.values)
          : {};
      }),
      onChange: (fn) => {
        if (controller.signal.aborted) return () => {};
        entry.settingsListeners.add(fn);
        return () => entry.settingsListeners.delete(fn);
      },
    },
    state: {
      get: () => getLatest().doc?.workspace.view_state?.[pluginId] ?? {},
      set: ownerOnly("Changing plugin state", async (values) => {
        const latest = getLatest();
        await latest.command({
          type: "content",
          command: {
            type: "setViewState",
            plugin: pluginId,
            values,
            epoch: latest.doc?.workspace.epoch ?? 0,
          },
        });
      }),
      onChange: (fn) => {
        if (controller.signal.aborted) return () => {};
        entry.stateListeners.add(fn);
        return () => entry.stateListeners.delete(fn);
      },
    },
    theme: {
      get: () => getLatest().theme,
      onChange: (fn) => {
        if (controller.signal.aborted) return () => {};
        entry.themeListeners.add(fn);
        return () => entry.themeListeners.delete(fn);
      },
    },
    workspace: {
      get: () => ({
        epoch: getLatest().doc?.workspace.epoch ?? 0,
        sources: listWorkspaceSources(getLatest().doc?.workspace.items ?? []),
      }),
      listSources: () => listWorkspaceSources(getLatest().doc?.workspace.items ?? []),
      startSource: ownerOnly("Starting a source", async (itemId) => {
        const latest = getLatest();
        const items = latest.doc?.workspace.items ?? [];
        if (!items.some((candidate) => candidate.id === itemId)) {
          throw new PluginRefusal("not_found", `Unknown source ${itemId}`);
        }
        try {
          await latest.show(itemId, undefined, { reuse: true, side: true });
        } catch (err) {
          if (err instanceof PluginRefusal) throw err;
          throw new PluginRefusal("refused", err instanceof Error ? err.message : String(err));
        }
      }),
      addLiveSource: () => {
        if (getLatest().readOnly) return;
        getLatest().run("add-live-stream");
      },
      snapshotSource: (itemId, entryId) => {
        const latest = getLatest();
        return fetchSourceSnapshot(
          latest.doc?.workspace.items ?? [],
          latest.sessionId,
          itemId,
          entryId,
          controller.signal,
        );
      },
      entitySnapshot: (itemId, entity, options) => {
        const latest = getLatest();
        return fetchEntitySnapshot(
          latest.doc?.workspace.items ?? [],
          latest.sessionId,
          itemId,
          options?.entry,
          entity,
          options?.slot,
          controller.signal,
        );
      },
      watchScenes: (targets, onScene, onSnapshots) =>
        controller.signal.aborted
          ? () => {}
          : track(watchSceneSources(targets, onScene, onSnapshots)),
      onChange: (fn) => {
        if (controller.signal.aborted) return () => {};
        entry.workspaceListeners.add(fn);
        return () => entry.workspaceListeners.delete(fn);
      },
      onPlayhead: (fn) => {
        if (controller.signal.aborted) return () => {};
        entry.playheadListeners.add(fn);
        fn(presented(getLatest().front));
        return () => entry.playheadListeners.delete(fn);
      },
    },
    viewer: {
      front: () => {
        const { front } = getLatest();
        return front && pluginViewer(front, AbortSignal.any([controller.signal, front.signal]));
      },
      readScenes: ownerOnly(
        "Reading lane scenes",
        async ({ item, entry: entryId }, slot, from, count) => {
          const session = getLatest().sessionId;
          if (!session) throw new PluginRefusal("not_found", "No active session");
          const params: LaneScenesQuery = { session, item, entry: entryId, slot, from, count };
          const query = new URLSearchParams(
            Object.entries(params).map(([key, value]) => [key, String(value)]),
          );
          const response = await apiFetch(`/api/lanes/scenes?${query}`, {
            signal: controller.signal,
          });
          return response.ok ? response.text() : failWith(response);
        },
      ),
      setLane: ownerOnly("Setting a derived lane", async (item, slot, lane) => {
        await getLatest().command({
          type: "content",
          command: {
            type: "setDerivedLane",
            item,
            slot,
            lane: lane && { ...lane, handler: handlerId(lane.handler) },
          },
        });
      }),
    },
    tasks: {
      run: ownerOnly("Running tasks", (task, options) => {
        const signal = options?.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal;
        return streamTask(
          getLatest().sessionId,
          options,
          { ...task, handler: handlerId(task.handler) },
          options?.onProgress ?? (() => {}),
          signal,
        );
      }),
    },
    files: {
      pick: ownerOnly("File picking", async (options) => {
        const pick = getLatest().pickPath;
        if (!pick) throw new PluginRefusal("refused", "File picking is not available");
        const request =
          options.mode === "folder"
            ? chooseFolder(options.title)
            : chooseFile(options.extensions ?? [], options.title);
        const path = await pick(request);
        if (path === null || controller.signal.aborted) return null;
        const answer = await ask("POST /api/plugins/grants", {
          request: { plugin: pluginId, path, kind: options.mode },
          signal: controller.signal,
        });
        if (!answer.ok) throw refusalFromWire(answer.error);
        return answer.value;
      }),
      async listGrants() {
        const answer = await ask("GET /api/plugins/grants/recent", {
          request: { plugin: pluginId },
          signal: controller.signal,
        });
        if (!answer.ok) throw refusalFromWire(answer.error);
        return answer.value.grants;
      },
      async list(grant, path, recursive) {
        const answer = await ask("GET /api/plugins/grants/list", {
          request: {
            plugin: pluginId,
            grant,
            path,
            recursive: recursive ? true : undefined,
          },
          signal: controller.signal,
        });
        if (!answer.ok) throw refusalFromWire(answer.error);
        return answer.value;
      },
      async read(options) {
        const query = new URLSearchParams({ plugin: pluginId, grant: options.grant });
        if (options.path !== undefined) query.set("path", options.path);
        if (options.offset !== undefined) query.set("offset", String(options.offset));
        if (options.length !== undefined) query.set("length", String(options.length));
        const response = await apiFetch(`/api/plugins/grants/read?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw refusalFromStatus(response.status, await readErrorReason(response));
        }
        const totalHeader = response.headers.get("x-total-size");
        if (options.encoding === "utf8") {
          const text = await response.text();
          const totalSize = totalHeader
            ? Number(totalHeader)
            : new TextEncoder().encode(text).length;
          return { text, totalSize };
        }
        const bytes = await response.arrayBuffer();
        const totalSize = totalHeader ? Number(totalHeader) : bytes.byteLength;
        return { bytes, totalSize };
      },
    },
  };

  return { entry, ctx };
}
