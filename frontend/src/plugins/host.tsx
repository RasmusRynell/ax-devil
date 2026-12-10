import { useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { useAccess } from "../client/access";
import { apiFetch, failWith } from "../client/api";
import { ask } from "../client/ask";
import { reasonOf } from "../client/errors";
import { chooseFile, chooseFolder, usePickPath } from "../client/pickPath";
import { useSettings } from "../client/settings";
import type { ErrorWire, PluginsInfo } from "../generated/api";
import { useCommand, useDoc, useOwnerSeat, useSession } from "../session/session";
import { boundViewers, useBoundViewer } from "../viewer/bound";
import { subscribeSceneSources } from "../viewer/sceneSources";
import { useShow, useViewers } from "../viewer/useViewers";
import {
  fetchEntitySnapshot,
  fetchSourceSnapshot,
  listWorkspaceSources,
  readErrorReason,
  refusalFromStatus,
  watchSceneSources,
} from "./busSources";
import { usePluginListing, visibleSettings, type PluginFrontend } from "./listing";
import { addPluginStyleSheet, pluginRegistry, setPluginTokens } from "./registry";
import { RunCommandContext } from "./RunDialog";
import { streamTask } from "./tasks";
import {
  PluginRefusal,
  type AmbientMount,
  type MainMount,
  type PlayheadState,
  type PluginContext,
  type PluginModule,
  type Refusal,
  type SidebarMount,
  type VideoMount,
} from "./types";

const unchanging = () => () => {};
const noSnapshot = () => undefined;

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

/** Function that dynamically imports a plugin frontend module by URL; overridable in tests. */
export type PluginLoader = (url: string) => Promise<PluginModule>;

const defaultLoader: PluginLoader = (url) => {
  const resolved = new URL(url, window.location.origin);
  const target = `${resolved.host}${resolved.pathname}${resolved.search}`;
  return import(/* @vite-ignore */ `//${target}`) as Promise<PluginModule>;
};

function assetBaseOf(frontendUrl: string): string {
  const match = /^(\/plugins\/[^/]+\/)/.exec(frontendUrl);
  return match ? match[1] : "/";
}

function resolveAsset(base: string, relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, "");
  return `${base}${clean}`;
}

interface ActivePlugin {
  url: string;
  controller: AbortController;
  disposers: (() => void)[];
  settingsListeners: Set<(values: Record<string, unknown>) => void>;
  stateListeners: Set<(values: Record<string, unknown>) => void>;
  themeListeners: Set<(theme: "dark" | "light") => void>;
  workspaceListeners: Set<() => void>;
  playheadListeners: Set<(playhead: PlayheadState) => void>;
  lastSettings: Record<string, unknown>;
  lastState: Record<string, unknown>;
}

function disposePlugin(pluginId: string, active: ActivePlugin) {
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

/**
 * Loads and manages in-process ES module frontend plugins for Owner seats.
 * Each plugin's `"frontend"` module is imported on load and torn down cleanly on reload, removal, or unmount.
 */
export function PluginHost({ loader = defaultLoader }: { loader?: PluginLoader }) {
  const { owner } = useAccess();
  const isOwnerSeat = useOwnerSeat();
  const canActivate = owner && isOwnerSeat;
  const listing = usePluginListing();
  const command = useCommand();
  const doc = useDoc();
  const sessionId = useSession().session?.id ?? null;
  const { values: appSettings } = useSettings();
  const run = useContext(RunCommandContext);
  const { active: frontViewer } = useViewers();
  const boundFront = useBoundViewer(frontViewer?.id);
  const frontStream = boundFront?.stream;
  const playing = useSyncExternalStore(
    frontStream ? frontStream.subscribe : unchanging,
    frontStream ? frontStream.getSnapshot : noSnapshot,
  );
  const playheadFrame = playing?.playhead;
  const playheadTimeUs = playing?.shown?.timestampUs ?? null;
  const playheadPlaying = playing?.playing ?? false;
  const currentPlayhead: PlayheadState | null =
    playheadFrame !== undefined
      ? { frame: playheadFrame, timeUs: playheadTimeUs, playing: playheadPlaying }
      : null;
  const show = useShow();
  const pickPath = usePickPath();

  const theme: "dark" | "light" = appSettings["ui.theme"] === "light" ? "light" : "dark";
  const latest = useRef({
    listing,
    command,
    doc,
    sessionId,
    theme,
    run,
    frontId: frontViewer?.id,
    playhead: currentPlayhead,
    show,
    pickPath,
  });
  latest.current = {
    listing,
    command,
    doc,
    sessionId,
    theme,
    run,
    frontId: frontViewer?.id,
    playhead: currentPlayhead,
    show,
    pickPath,
  };

  const activeRef = useRef(new Map<string, ActivePlugin>());

  // Activate newly loaded or reloaded plugins, and dispose removed ones.
  useEffect(() => {
    const active = activeRef.current;
    if (!canActivate) {
      for (const [id, entry] of active) disposePlugin(id, entry);
      active.clear();
      return;
    }

    const desired = new Map<string, PluginFrontend>();
    for (const fe of listing.frontends) desired.set(fe.id, fe);

    for (const [id, entry] of active.entries()) {
      const next = desired.get(id);
      if (!next || next.url !== entry.url) {
        disposePlugin(id, entry);
        active.delete(id);
      }
    }

    for (const [pluginId, fe] of desired) {
      if (active.has(pluginId)) continue;
      const controller = new AbortController();
      const disposers: (() => void)[] = [];
      const track = (fn: () => void): (() => void) => {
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
        controller,
        disposers,
        settingsListeners: new Set(),
        stateListeners: new Set(),
        themeListeners: new Set(),
        workspaceListeners: new Set(),
        playheadListeners: new Set(),
        lastSettings: fe.settings,
        lastState: latest.current.doc?.workspace.view_state?.[pluginId] ?? {},
      };
      active.set(pluginId, entry);

      const base = assetBaseOf(fe.url);
      const ctx: PluginContext = {
        pluginId,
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
            if (slot === "video")
              return track(pluginRegistry.addVideo(pluginId, def as VideoMount));
            return track(pluginRegistry.addAmbient(pluginId, def as AmbientMount));
          },
        } as PluginContext["ui"],
        commands: {
          register: (def) =>
            controller.signal.aborted ? () => {} : track(pluginRegistry.addCommand(pluginId, def)),
          run: (id, at) => latest.current.run(id, at),
        },
        settings: {
          get: () => {
            const found = latest.current.listing.frontends.find((f) => f.id === pluginId);
            return found ? found.settings : {};
          },
          async set(patch) {
            const response = await apiFetch("/api/plugins/settings", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ plugin: pluginId, values: patch, merge: true }),
              signal: controller.signal,
            });
            if (!response.ok) return failWith(response);
            const updated = (await response.json()) as PluginsInfo;
            latest.current.listing.apply(updated);
            const next = updated.plugins.find(
              ({ status }) => status.state === "loaded" && status.id === pluginId,
            );
            return next?.status.state === "loaded"
              ? visibleSettings(next.status.settings, next.status.values)
              : {};
          },
          onChange: (fn) => {
            entry.settingsListeners.add(fn);
            return () => entry.settingsListeners.delete(fn);
          },
        },
        state: {
          get: () => latest.current.doc?.workspace.view_state?.[pluginId] ?? {},
          async set(values) {
            await latest.current.command({
              type: "content",
              command: {
                type: "setViewState",
                plugin: pluginId,
                values,
                epoch: latest.current.doc?.workspace.epoch ?? 0,
              },
            });
          },
          onChange: (fn) => {
            entry.stateListeners.add(fn);
            return () => entry.stateListeners.delete(fn);
          },
        },
        theme: {
          get: () => latest.current.theme,
          onChange: (fn) => {
            entry.themeListeners.add(fn);
            return () => entry.themeListeners.delete(fn);
          },
        },
        workspace: {
          get: () => ({
            epoch: latest.current.doc?.workspace.epoch ?? 0,
            sources: listWorkspaceSources(latest.current.doc?.workspace.items ?? []),
          }),
          listSources: () => listWorkspaceSources(latest.current.doc?.workspace.items ?? []),
          async startSource(itemId) {
            const items = latest.current.doc?.workspace.items ?? [];
            if (!items.some((candidate) => candidate.id === itemId)) {
              throw new PluginRefusal("not_found", `Unknown source ${itemId}`);
            }
            try {
              await latest.current.show(itemId, undefined, { reuse: true, side: true });
            } catch (err) {
              if (err instanceof PluginRefusal) throw err;
              throw new PluginRefusal("refused", err instanceof Error ? err.message : String(err));
            }
          },
          addLiveSource: () => latest.current.run("add-live-stream"),
          snapshotSource: (itemId, entryId) =>
            fetchSourceSnapshot(
              latest.current.doc?.workspace.items ?? [],
              latest.current.sessionId,
              itemId,
              entryId,
              controller.signal,
            ),
          entitySnapshot: (itemId, entity, options) =>
            fetchEntitySnapshot(
              latest.current.doc?.workspace.items ?? [],
              latest.current.sessionId,
              itemId,
              options?.entry,
              entity,
              options?.slot,
              controller.signal,
            ),
          watchScenes: (targets, onScene, onSnapshots) =>
            track(watchSceneSources(targets, onScene, onSnapshots)),
          onChange: (fn) => {
            entry.workspaceListeners.add(fn);
            return () => entry.workspaceListeners.delete(fn);
          },
          onPlayhead: (fn) => {
            entry.playheadListeners.add(fn);
            if (latest.current.playhead) fn(latest.current.playhead);
            return () => entry.playheadListeners.delete(fn);
          },
        },
        viewer: {
          front: () => {
            const viewers = boundViewers(latest.current.frontId);
            return viewers[0];
          },
          async readScenes({ item, entry: entryId }, slot, from, count) {
            const query = new URLSearchParams({
              item,
              entry: entryId,
              slot,
              from: String(from),
              count: String(count),
            });
            const response = await apiFetch(`/api/lanes/scenes?${query}`, {
              signal: controller.signal,
            });
            return response.ok ? response.text() : failWith(response);
          },
          async setLane(item, slot, lane) {
            await latest.current.command({
              type: "content",
              command: { type: "setDerivedLane", item, slot, lane },
            });
          },
        },
        tasks: {
          run: (task, options) => {
            const signal = options?.signal
              ? AbortSignal.any([controller.signal, options.signal])
              : controller.signal;
            return streamTask(
              { item: options?.item ?? null, entry: options?.entry ?? null },
              task,
              options?.onProgress ?? (() => {}),
              signal,
            );
          },
        },
        files: {
          async pick(options) {
            const pick = latest.current.pickPath;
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
          },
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

      void (async () => {
        try {
          const mod = await loader(fe.url);
          if (controller.signal.aborted) return;
          const cleanup = await mod.activate?.(ctx);
          if (typeof cleanup === "function") {
            if (controller.signal.aborted) cleanup();
            else disposers.push(cleanup);
          }
          pluginRegistry.setError(pluginId, null);
        } catch (err) {
          if (controller.signal.aborted) return;
          disposePlugin(pluginId, entry);
          pluginRegistry.setError(pluginId, err instanceof Error ? err.message : String(err));
        }
      })();
    }
  }, [canActivate, listing.frontends, loader]);

  // Notify settings listeners when plugin settings change.
  useEffect(() => {
    for (const fe of listing.frontends) {
      const entry = activeRef.current.get(fe.id);
      if (!entry) continue;
      if (JSON.stringify(entry.lastSettings) === JSON.stringify(fe.settings)) continue;
      entry.lastSettings = fe.settings;
      for (const listener of entry.settingsListeners) listener(fe.settings);
    }
  }, [listing.frontends]);

  // Notify session view_state listeners when view_state changes.
  useEffect(() => {
    const viewState = doc?.workspace.view_state ?? {};
    for (const [pluginId, entry] of activeRef.current) {
      const next = viewState[pluginId] ?? {};
      if (JSON.stringify(entry.lastState) === JSON.stringify(next)) continue;
      entry.lastState = next;
      for (const listener of entry.stateListeners) listener(next);
    }
  }, [doc?.workspace.view_state]);

  // Notify workspace listeners when workspace items/epoch or open scene sources change.
  useEffect(() => {
    for (const entry of activeRef.current.values()) {
      for (const listener of entry.workspaceListeners) listener();
    }
  }, [doc?.workspace]);

  useEffect(
    () =>
      subscribeSceneSources(() => {
        for (const entry of activeRef.current.values()) {
          for (const listener of entry.workspaceListeners) listener();
        }
      }),
    [],
  );

  // Notify theme listeners when app theme changes.
  useEffect(() => {
    for (const entry of activeRef.current.values()) {
      for (const listener of entry.themeListeners) listener(theme);
    }
  }, [theme]);

  // Notify playhead listeners when the front viewer's playhead changes.
  useEffect(() => {
    if (playheadFrame === undefined) return;
    const state: PlayheadState = {
      frame: playheadFrame,
      timeUs: playheadTimeUs,
      playing: playheadPlaying,
    };
    for (const entry of activeRef.current.values()) {
      for (const listener of entry.playheadListeners) listener(state);
    }
  }, [playheadFrame, playheadTimeUs, playheadPlaying]);

  // Tear down all active plugins on unmount.
  useEffect(
    () => () => {
      for (const [id, entry] of activeRef.current) disposePlugin(id, entry);
      activeRef.current.clear();
    },
    [],
  );

  return null;
}
