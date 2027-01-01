/** The last persisted Device batch, read atomically from the shell cache before paint. */
export interface DeviceSnapshot {
  batch?: string;
  values: Record<string, unknown>;
  sequence: number;
}
/** The outcome of one admitted Device batch; replies do not publish saved values. */
export interface DeviceReply {
  sequence: number | null;
  reason: string | null;
}

import { useEffect, useState } from "react";

/** Fractions of the visible target's picture, before window scaling. */
export interface AgentRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AgentTarget {
  ref?: number;
  target?: string;
  plugin?: string;
  pane?: string;
  lane?: string;
  frame?: number;
  role?: string;
  caption?: string;
}

/** One action in a batch. Names can address controls revealed by earlier steps. */
export type AgentStep =
  | { action: "clear" }
  | { action: "say"; caption: string }
  | { action: "wait"; caption: string }
  | (AgentTarget &
      (
        | { action: "activate"; region?: AgentRegion; button?: "left" | "right" }
        | { action: "highlight"; region?: AgentRegion }
        | { action: "scroll"; direction: "up" | "down" }
        | { action: "set_value"; value: string }
      ));

/** The same stops can be visited with the user or bookmarked when explicitly requested. */
export type FrameRequest = {
  pane?: string;
} & (
  | { name: "compare"; mode?: "first" | "review" | "bookmark" }
  | { name: "review_frames"; frames: number[] | "selected"; mode?: "review" | "bookmark" }
);

/** Window-local actions. The desktop shell handles screenshots and connection lifetime. */
export type AgentRequest =
  | FrameRequest
  | { name: "capture_window" }
  | { name: "observe" }
  | { name: "show_setting"; setting: string; caption?: string }
  | { name: "perform"; steps: AgentStep[]; observe?: boolean };

/** A single chat can use a local Owner document while the device setting is enabled. */
export interface AgentBridge {
  configuration(): Promise<string>;
  stop(): void;
  listen(
    request: (action: AgentRequest) => Promise<object>,
    active: (connected: boolean, leaveCue: boolean) => void,
    error: (message: string) => void,
  ): () => void;
}

/**
 * What the Electron shell's preload exposes to the page; absent in a plain browser. A method the shell does not offer
 * this window is absent too: a window on another machine's server has none of this machine's native features.
 */
export interface WindowBridge {
  agent?: AgentBridge;
  /** Linux fallback for a maximized title drag; other platforms use their native drag region. */
  restoreDrag?(phase: "start" | "move" | "end", titleHeight?: number): void;
  minimize(): void;
  toggleMaximize(): void;
  close(): void;
  /** Puts the whole window into or out of fullscreen. */
  toggleFullScreen(): void;
  /** Reports whether the window is fullscreen at once and on every change after; returns the way to stop listening. */
  onFullScreenChange(listener: (fullscreen: boolean) => void): () => void;
  /** Opens the native file dialog for one video file. Resolves to the absolute path chosen; null when cancelled. */
  pickVideo?: () => Promise<string | null>;
  /**
   * Opens the native file dialog for one overlay file, filtered to `extensions` (each lowercase with its dot, as a
   * decoder declares it; none leaves every file). Resolves to the absolute path chosen; null when cancelled.
   */
  pickOverlay?: (extensions: readonly string[]) => Promise<string | null>;
  /** Opens the native folder dialog titled `title`, which names what is chosen. Resolves to the absolute path chosen; null when cancelled. */
  pickFolder?: (title?: string) => Promise<string | null>;
  /**
   * Opens the native save dialog for an export, suggesting the separate `name` and optional `folder`. Resolves to the absolute path chosen, which ends in
   * `.extension`; null when cancelled.
   */
  pickExportFile?: (
    name: string,
    extension: "mp4" | "png" | "csv",
    folder?: string,
  ) => Promise<string | null>;
  /** Opens the native file dialog for a saved workspace. Resolves to the absolute path chosen; null when cancelled. */
  pickOpenWorkspace?: () => Promise<string | null>;
  /**
   * Opens the native save dialog for a workspace, suggesting `name`, or `currentPath` when it has a file. Resolves to
   * the absolute path chosen, with the workspace suffix; null when cancelled.
   */
  pickSaveWorkspace?: (name: string, currentPath: string | null) => Promise<string | null>;
  /** Reports the current state at once and every change after; returns the way to stop listening. */
  onMaximizedChange(listener: (maximized: boolean) => void): () => void;
  /**
   * Replaces this window with one on another machine's server, given its address or a join link. Rejects with the
   * reason when the address is not a web address.
   */
  connect?: (target: string, password?: string) => Promise<void>;
  /** Replaces this window with one on the local backend; only a window on another machine's server has it. */
  disconnect?: () => Promise<void>;
  /** The desktop app's own version. */
  appVersion(): Promise<string>;
  /** Opens the folder of the log file at this absolute path in the file manager. */
  openLogs?: (file: string) => Promise<void>;
  /** Closes the app and starts it again. Absent when the app did not start its backend. */
  restart?(): void;
  /** The last persisted values and sequence in one cache-only snapshot, read before the page paints. */
  deviceValues?(): DeviceSnapshot;
  /** Stores one Device batch; the reply reports its sequence and failure, but never publishes values. */
  setDeviceValues?(
    changes: Record<string, string | boolean | null>,
    batch: string,
  ): Promise<DeviceReply>;
  /** Announces every persisted snapshot to this document, including its own writes; returns the way to stop listening. */
  onDeviceValuesChange?(listener: (snapshot: DeviceSnapshot) => void): () => void;
  /** The page zoom factor (1 is 100%), read when asked. */
  zoomFactor?(): number;
}

declare global {
  interface Window {
    axDevilWindow?: WindowBridge;
  }
}

/** Puts the whole application into or out of fullscreen: the window in the desktop, the page in a browser. */
export function toggleAppFullscreen(): void {
  if (window.axDevilWindow) window.axDevilWindow.toggleFullScreen();
  else if (document.fullscreenElement === document.documentElement) void document.exitFullscreen();
  else {
    // A lane or another element may be fullscreen: it gives way to the page. A refused request leaves things as they are.
    void Promise.resolve(document.fullscreenElement && document.exitFullscreen())
      .then(() => document.documentElement.requestFullscreen())
      .catch(() => {});
  }
}

/** Whether the whole application is fullscreen, however it got there: the window in the desktop, the page in a browser. */
export function useAppFullscreen(): boolean {
  const bridge = window.axDevilWindow;
  const [fullscreen, setFullscreen] = useState(
    !bridge && document.fullscreenElement === document.documentElement,
  );
  useEffect(() => {
    if (bridge) return bridge.onFullScreenChange(setFullscreen);
    const changed = () => setFullscreen(document.fullscreenElement === document.documentElement);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, [bridge]);
  return fullscreen;
}

/**
 * Where this page comes from: `browser` (no desktop shell around it), `local` (the desktop's own backend) or
 * `remote` (another machine's server, in the desktop). The shell says which, by offering `disconnect` only to a remote
 * window; the role never does.
 */
export function useServerKind(): "browser" | "local" | "remote" {
  if (!window.axDevilWindow) return "browser";
  return window.axDevilWindow.disconnect ? "remote" : "local";
}

/** Whether the desktop window is maximized, shared by its title gestures and controls. */
export function useWindowMaximized(): boolean {
  const bridge = window.axDevilWindow;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => bridge?.onMaximizedChange(setMaximized), [bridge]);
  return maximized;
}
