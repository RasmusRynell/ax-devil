import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePickPath } from "../client/pickPath";
import { useSettings } from "../client/settings";
import { useCommand, useDoc, useSession } from "../session/session";
import { useBoundViewer } from "../viewer/bound";
import { subscribeSceneSources } from "../viewer/sceneSources";
import { useShow, useViewers } from "../viewer/useViewers";
import {
  createPluginContext,
  disposePlugin,
  type ActivePlugin,
  type HostSnapshot,
} from "./context";
import { usePluginListing, usePluginMode, type PluginFrontend } from "./listing";
import { pluginRegistry } from "./registry";
import { RunCommandContext } from "./RunDialog";
import type { PlayheadState, PluginModule } from "./types";

const unchanging = () => () => {};
const noSnapshot = () => undefined;

/** Function that dynamically imports a plugin frontend module by URL; overridable in tests. */
export type PluginLoader = (url: string) => Promise<PluginModule>;

const defaultLoader: PluginLoader = (url) => {
  const resolved = new URL(url, window.location.origin);
  const target = `${resolved.host}${resolved.pathname}${resolved.search}`;
  return import(/* @vite-ignore */ `//${target}`) as Promise<PluginModule>;
};

function resolveTheme(setting: unknown): "dark" | "light" {
  if (setting === "light") return "light";
  if (setting === "dark") return "dark";
  return typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: light)").matches
    ? "light"
    : "dark";
}

function useEffectiveTheme(setting: unknown): "dark" | "light" {
  const [effective, setEffective] = useState<"dark" | "light">(() => resolveTheme(setting));
  useEffect(() => {
    setEffective(resolveTheme(setting));
    if (setting !== "auto" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => setEffective(mq.matches ? "light" : "dark");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [setting]);
  return effective;
}

/**
 * Loads and manages in-process ES module frontend plugins for Owner seats, and read-only for Guest seats when the
 * shared session allows plugin views.
 * Each plugin's `"frontend"` module is imported on load and torn down cleanly on reload, removal, or unmount.
 */
export function PluginHost({ loader = defaultLoader }: { loader?: PluginLoader }) {
  const mode = usePluginMode();
  const readOnly = mode !== "owner";
  const canActivate = mode !== "off";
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

  const theme = useEffectiveTheme(appSettings["ui.theme"]);
  const latest = useRef<HostSnapshot>({
    readOnly,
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
    readOnly,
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
      if (!next || next.url !== entry.url || entry.readOnly !== readOnly) {
        disposePlugin(id, entry);
        active.delete(id);
      }
    }

    for (const [pluginId, fe] of desired) {
      if (active.has(pluginId)) continue;
      const { entry, ctx } = createPluginContext(pluginId, fe, () => latest.current);
      active.set(pluginId, entry);

      void (async () => {
        try {
          const mod = await loader(fe.url);
          if (entry.controller.signal.aborted) return;
          const cleanup = await mod.activate?.(ctx);
          if (typeof cleanup === "function") {
            if (entry.controller.signal.aborted) cleanup();
            else entry.disposers.push(cleanup);
          }
          pluginRegistry.setError(pluginId, null);
        } catch (err) {
          if (entry.controller.signal.aborted) return;
          disposePlugin(pluginId, entry);
          pluginRegistry.setError(pluginId, err instanceof Error ? err.message : String(err));
        }
      })();
    }
  }, [canActivate, readOnly, listing.frontends, loader]);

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
