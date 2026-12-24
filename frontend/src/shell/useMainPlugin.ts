import { useEffect, useMemo, useRef } from "react";
import { useAccess } from "../client/access";
import { useSettings } from "../client/settings";
import { usePluginListing } from "../plugins/listing";
import { usePluginRegistry, type RegisteredMainMount } from "../plugins/registry";
import { useAllowed, useSetView, useView } from "../session/session";
import { pluginLeaves } from "../viewer/layout";
import { closePlugin, openPlugin } from "../viewer/placement";

/** The open main plugin mounts in the layout, with Owner persistence across restarts. */
export interface MainPluginState {
  views: readonly RegisteredMainMount[];
  activeIds: ReadonlySet<string>;
  open: (id: string) => void;
  close: (id: string) => void;
}

/**
 * Manages `main` plugin mounts inside the window's split layout. Persists the Owner's latest open mount in Personal
 * settings so restarts reopen it once its frontend plugin registers it.
 */
export function useMainPlugin(onFull?: () => void): MainPluginState {
  const { owner } = useAccess();
  const allowed = useAllowed();
  const { values, set } = useSettings();
  const pluginListing = usePluginListing();
  const { main: mainViews } = usePluginRegistry();
  const [layout] = useView("layout");
  const setView = useSetView();
  const restored = useRef(false);
  const onFullRef = useRef(onFull);
  onFullRef.current = onFull;

  const openIds = useMemo(() => pluginLeaves(layout), [layout]);
  const views = useMemo(
    () => mainViews.filter((entry) => openIds.includes(entry.fullId)),
    [mainViews, openIds],
  );
  const activeIds = useMemo(() => new Set(views.map((entry) => entry.fullId)), [views]);

  const open = (nextId: string) => {
    restored.current = true;
    let refused = false;
    setView((now) => {
      const next = openPlugin(now, nextId);
      if (!next) {
        refused = true;
        return now;
      }
      return next;
    });
    if (refused) {
      onFullRef.current?.();
      return;
    }
    if (owner) void set("ui.main_plugin", nextId);
  };

  const close = (closeId: string) => {
    restored.current = true;
    let remaining = "";
    setView((now) => {
      const next = closePlugin(now, closeId);
      remaining = pluginLeaves(next.layout)[0] ?? "";
      return next;
    });
    if (owner) void set("ui.main_plugin", remaining);
  };

  useEffect(() => {
    if (!owner || !allowed.view || pluginListing.value === undefined) return;
    if (restored.current) return;
    const saved = typeof values["ui.main_plugin"] === "string" ? values["ui.main_plugin"] : "";
    if (!saved || openIds.includes(saved)) {
      restored.current = true;
      return;
    }
    if (mainViews.some((entry) => entry.fullId === saved)) {
      restored.current = true;
      setView((now) => openPlugin(now, saved) ?? now);
      return;
    }
    const savedPlugin = saved.split(".")[0];
    if (
      pluginListing.failed === 0 &&
      !pluginListing.frontends.some((fe) => fe.id === savedPlugin)
    ) {
      restored.current = true;
      void set("ui.main_plugin", "");
    }
  }, [
    owner,
    allowed.view,
    pluginListing.value,
    pluginListing.failed,
    pluginListing.frontends,
    values,
    openIds,
    mainViews,
    setView,
    set,
  ]);

  useEffect(() => {
    if (!owner || !allowed.view || pluginListing.value === undefined || pluginListing.failed > 0)
      return;
    const loadedPlugins = new Set(pluginListing.frontends.map((fe) => fe.id));
    const gone = openIds.filter((id) => !loadedPlugins.has(id.split(".")[0]));
    if (gone.length === 0) return;
    let remaining = "";
    setView((now) => {
      const next = gone.reduce(closePlugin, now);
      remaining = pluginLeaves(next.layout)[0] ?? "";
      return next;
    });
    void set("ui.main_plugin", remaining);
  }, [
    owner,
    allowed.view,
    pluginListing.value,
    pluginListing.failed,
    pluginListing.frontends,
    openIds,
    setView,
    set,
  ]);

  return { views, activeIds, open, close };
}
