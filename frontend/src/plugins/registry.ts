import { useSyncExternalStore } from "react";
import type { AmbientMount, MainMount, RuntimeCommandDef, SidebarMount, VideoMount } from "./types";

/** A registered sidebar mount with its owning plugin id and qualified `<plugin>.<id>` name. */
export interface RegisteredSidebarMount extends SidebarMount {
  plugin: string;
  fullId: string;
}

/** A registered main-area mount with its owning plugin id and qualified `<plugin>.<id>` name. */
export interface RegisteredMainMount extends MainMount {
  plugin: string;
  fullId: string;
}

/** A registered video-pane overlay mount with its owning plugin id and qualified `<plugin>.<id>` name. */
export interface RegisteredVideoMount extends VideoMount {
  plugin: string;
  fullId: string;
}

/** A registered ambient overlay mount with its owning plugin id and qualified `<plugin>.<id>` name. */
export interface RegisteredAmbientMount extends AmbientMount {
  plugin: string;
  fullId: string;
}

/** A registered runtime command with its owning plugin id and qualified `<plugin>.<id>` name. */
export interface RegisteredRuntimeCommand extends RuntimeCommandDef {
  plugin: string;
  fullId: string;
}

/** Snapshot of all UI mounts, runtime commands, and load errors registered by active frontend plugins. */
export interface PluginRegistrySnapshot {
  sidebar: readonly RegisteredSidebarMount[];
  main: readonly RegisteredMainMount[];
  video: readonly RegisteredVideoMount[];
  ambient: readonly RegisteredAmbientMount[];
  commands: readonly RegisteredRuntimeCommand[];
  errors: ReadonlyMap<string, string>;
}

const EMPTY_SNAPSHOT: PluginRegistrySnapshot = {
  sidebar: [],
  main: [],
  video: [],
  ambient: [],
  commands: [],
  errors: new Map(),
};

/**
 * In-memory registry of UI mounts, runtime commands, and load errors registered by in-process frontend plugins.
 * Emits immutable snapshots for React `useSyncExternalStore`.
 */
export class PluginRegistry {
  private sidebar: RegisteredSidebarMount[] = [];
  private main: RegisteredMainMount[] = [];
  private video: RegisteredVideoMount[] = [];
  private ambient: RegisteredAmbientMount[] = [];
  private commands: RegisteredRuntimeCommand[] = [];
  private errors = new Map<string, string>();
  private listeners = new Set<() => void>();
  private cached: PluginRegistrySnapshot = EMPTY_SNAPSHOT;

  private notify() {
    this.cached = {
      sidebar: [...this.sidebar],
      main: [...this.main],
      video: [...this.video],
      ambient: [...this.ambient],
      commands: [...this.commands],
      errors: new Map(this.errors),
    };
    for (const listener of this.listeners) listener();
  }

  /** Subscribes to registry updates; returns an unsubscribe callback. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Returns the current immutable registry snapshot. */
  getSnapshot = (): PluginRegistrySnapshot => this.cached;

  /** Registers a sidebar panel mount and returns a disposer. */
  addSidebar(plugin: string, def: SidebarMount): () => void {
    const fullId = `${plugin}.${def.id}`;
    const entry: RegisteredSidebarMount = { ...def, plugin, fullId };
    this.sidebar = [...this.sidebar.filter((item) => item.fullId !== fullId), entry];
    this.notify();
    return () => {
      const next = this.sidebar.filter((item) => item !== entry);
      if (next.length !== this.sidebar.length) {
        this.sidebar = next;
        this.notify();
      }
    };
  }

  /** Registers a main-area panel mount and returns a disposer. */
  addMain(plugin: string, def: MainMount): () => void {
    const fullId = `${plugin}.${def.id}`;
    const entry: RegisteredMainMount = { ...def, plugin, fullId };
    this.main = [...this.main.filter((item) => item.fullId !== fullId), entry];
    this.notify();
    return () => {
      const next = this.main.filter((item) => item !== entry);
      if (next.length !== this.main.length) {
        this.main = next;
        this.notify();
      }
    };
  }

  /** Registers a video-pane overlay mount and returns a disposer. */
  addVideo(plugin: string, def: VideoMount): () => void {
    const fullId = `${plugin}.${def.id}`;
    const entry: RegisteredVideoMount = { ...def, plugin, fullId };
    this.video = [...this.video.filter((item) => item.fullId !== fullId), entry];
    this.notify();
    return () => {
      const next = this.video.filter((item) => item !== entry);
      if (next.length !== this.video.length) {
        this.video = next;
        this.notify();
      }
    };
  }

  /** Registers an ambient viewport overlay mount and returns a disposer. */
  addAmbient(plugin: string, def: AmbientMount): () => void {
    const fullId = `${plugin}.${def.id}`;
    const entry: RegisteredAmbientMount = { ...def, plugin, fullId };
    this.ambient = [...this.ambient.filter((item) => item.fullId !== fullId), entry];
    this.notify();
    return () => {
      const next = this.ambient.filter((item) => item !== entry);
      if (next.length !== this.ambient.length) {
        this.ambient = next;
        this.notify();
      }
    };
  }

  /** Registers a runtime command and returns a disposer. */
  addCommand(plugin: string, def: RuntimeCommandDef): () => void {
    const fullId = `${plugin}.${def.id}`;
    const entry: RegisteredRuntimeCommand = { ...def, plugin, fullId };
    this.commands = [...this.commands.filter((item) => item.fullId !== fullId), entry];
    this.notify();
    return () => {
      const next = this.commands.filter((item) => item !== entry);
      if (next.length !== this.commands.length) {
        this.commands = next;
        this.notify();
      }
    };
  }

  /** Records or clears an activation/load error for a plugin. */
  setError(plugin: string, message: string | null) {
    if (message === null) {
      if (!this.errors.has(plugin)) return;
      this.errors.delete(plugin);
    } else {
      if (this.errors.get(plugin) === message) return;
      this.errors.set(plugin, message);
    }
    this.notify();
  }

  /** Removes every mount, command, and error belonging to `plugin`. */
  clearPlugin(plugin: string) {
    const prevCount =
      this.sidebar.length +
      this.main.length +
      this.video.length +
      this.ambient.length +
      this.commands.length +
      (this.errors.has(plugin) ? 1 : 0);
    this.sidebar = this.sidebar.filter((item) => item.plugin !== plugin);
    this.main = this.main.filter((item) => item.plugin !== plugin);
    this.video = this.video.filter((item) => item.plugin !== plugin);
    this.ambient = this.ambient.filter((item) => item.plugin !== plugin);
    this.commands = this.commands.filter((item) => item.plugin !== plugin);
    this.errors.delete(plugin);
    const nextCount =
      this.sidebar.length +
      this.main.length +
      this.video.length +
      this.ambient.length +
      this.commands.length;
    if (nextCount !== prevCount) this.notify();
  }

  /** Resets the entire registry; used in tests. */
  reset() {
    this.sidebar = [];
    this.main = [];
    this.video = [];
    this.ambient = [];
    this.commands = [];
    this.errors.clear();
    this.notify();
  }
}

/** The shared app-wide frontend plugin registry. */
export const pluginRegistry = new PluginRegistry();

/** Subscribes a React component to the shared frontend plugin registry. */
export function usePluginRegistry(): PluginRegistrySnapshot {
  return useSyncExternalStore(pluginRegistry.subscribe, pluginRegistry.getSnapshot);
}

/** Injects a stylesheet into the document and returns a disposer that removes it. */
export function addPluginStyleSheet(plugin: string, css: string): () => void {
  if (
    typeof CSSStyleSheet !== "undefined" &&
    "replaceSync" in CSSStyleSheet.prototype &&
    Array.isArray(document.adoptedStyleSheets)
  ) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    };
  }
  const style = document.createElement("style");
  style.dataset.axDevilPlugin = plugin;
  style.textContent = css;
  document.head.appendChild(style);
  return () => {
    style.remove();
  };
}

const tokenStacks = new Map<
  string,
  { baseline: string; entries: Array<{ id: symbol; value: string | null }> }
>();

function applyToken(prop: string, value: string | null) {
  const root = document.documentElement.style;
  if (value === null || value === "") root.removeProperty(prop);
  else root.setProperty(prop, value);
}

/**
 * Sets CSS custom properties on `:root` and returns a disposer.
 * Multiple plugins may override the same token independently; disposing one reveals the latest
 * remaining override and restores the original baseline only when none remain.
 */
export function setPluginTokens(tokens: Record<string, string | null>): () => void {
  const root = document.documentElement.style;
  const id = Symbol("plugin-tokens");
  const props: string[] = [];

  for (const [key, value] of Object.entries(tokens)) {
    const prop = key.startsWith("--") ? key : `--${key}`;
    props.push(prop);
    let stack = tokenStacks.get(prop);
    if (!stack) {
      stack = { baseline: root.getPropertyValue(prop), entries: [] };
      tokenStacks.set(prop, stack);
    }
    stack.entries.push({ id, value });
    applyToken(prop, value);
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const prop of props) {
      const stack = tokenStacks.get(prop);
      if (!stack) continue;
      stack.entries = stack.entries.filter((entry) => entry.id !== id);
      if (stack.entries.length > 0) {
        applyToken(prop, stack.entries[stack.entries.length - 1].value);
      } else {
        applyToken(prop, stack.baseline || null);
        tokenStacks.delete(prop);
      }
    }
  };
}
