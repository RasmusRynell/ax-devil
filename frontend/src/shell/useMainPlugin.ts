import { useEffect, useRef, useState } from "react";
import { useAccess } from "../client/access";
import { useSettings } from "../client/settings";
import { usePluginListing, usePluginViews, viewName, type PluginView } from "../plugins/listing";
import { useAllowed, useView } from "../session/session";

/** The open main plugin view and split state, persisted across restarts for the Owner. */
export interface MainPluginState {
  id: string | undefined;
  view: PluginView | null;
  split: boolean;
  open: (id: string) => void;
  close: () => void;
  toggleSplit: () => void;
}

/**
 * Manages the active `main` plugin view and its split preference. Persists the Owner's choice in Personal settings so
 * restarts reopen the same view once `/api/plugins` has loaded, clearing the saved id when the view is no longer
 * installed or when closed.
 */
export function useMainPlugin(): MainPluginState {
  const { owner } = useAccess();
  const allowed = useAllowed();
  const { values, set } = useSettings();
  const pluginListing = usePluginListing();
  const mainViews = usePluginViews("main");
  const [id, setId] = useView("mainPlugin");
  const [split, setSplit] = useState(() => !owner || values["ui.main_plugin_split"] !== false);
  const restored = useRef(false);
  const view = mainViews.find((entry) => viewName(entry) === id) ?? null;

  const open = (nextId: string) => {
    restored.current = true;
    setId(nextId);
    if (owner) void set("ui.main_plugin", nextId);
  };

  const close = () => {
    restored.current = true;
    setId(undefined);
    if (owner) void set("ui.main_plugin", "");
  };

  const toggleSplit = () => {
    const next = !split;
    setSplit(next);
    if (owner) void set("ui.main_plugin_split", next);
  };

  useEffect(() => {
    if (!owner || !allowed.view || pluginListing.value === undefined) return;
    if (restored.current) return;
    restored.current = true;
    const saved = typeof values["ui.main_plugin"] === "string" ? values["ui.main_plugin"] : "";
    if (!saved || id) return;
    if (mainViews.some((entry) => viewName(entry) === saved)) setId(saved);
    else void set("ui.main_plugin", "");
  }, [owner, allowed.view, pluginListing.value, values, id, mainViews, setId, set]);

  return { id, view, split, open, close, toggleSplit };
}
