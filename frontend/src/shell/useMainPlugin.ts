import { useEffect, useRef, useState } from "react";
import { useAccess } from "../client/access";
import { useSettings } from "../client/settings";
import { usePluginListing } from "../plugins/listing";
import { usePluginRegistry, type RegisteredMainMount } from "../plugins/registry";
import { useAllowed, useView } from "../session/session";

/** The open main plugin mount and split state, persisted across restarts for the Owner. */
export interface MainPluginState {
  id: string | undefined;
  view: RegisteredMainMount | null;
  split: boolean;
  open: (id: string) => void;
  close: () => void;
  toggleSplit: () => void;
}

/**
 * Manages the active `main` plugin mount and its split preference. Persists the Owner's choice in Personal settings so
 * restarts reopen the same mount once its frontend plugin registers it.
 */
export function useMainPlugin(): MainPluginState {
  const { owner } = useAccess();
  const allowed = useAllowed();
  const { values, set } = useSettings();
  const pluginListing = usePluginListing();
  const { main: mainViews } = usePluginRegistry();
  const [id, setId] = useView("mainPlugin");
  const [split, setSplit] = useState(() => !owner || values["ui.main_plugin_split"] !== false);
  const restored = useRef(false);
  const view = mainViews.find((entry) => entry.fullId === id) ?? null;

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
    const saved = typeof values["ui.main_plugin"] === "string" ? values["ui.main_plugin"] : "";
    if (!saved || id) {
      restored.current = true;
      return;
    }
    if (mainViews.some((entry) => entry.fullId === saved)) {
      restored.current = true;
      setId(saved);
      return;
    }
    const savedPlugin = saved.split(".")[0];
    if (!pluginListing.frontends.some((fe) => fe.id === savedPlugin)) {
      restored.current = true;
      void set("ui.main_plugin", "");
    }
  }, [
    owner,
    allowed.view,
    pluginListing.value,
    pluginListing.frontends,
    values,
    id,
    mainViews,
    setId,
    set,
  ]);

  return { id, view, split, open, close, toggleSplit };
}
