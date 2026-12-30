import type { LaneFrame } from "../lanes/contract";

/** An open viewer (recorded or live) that can supply its currently presented lane entities. */
export interface SceneSource {
  viewer: number;
  item: string;
  entry: string;
  getSnapshot(): {
    readonly lanes: readonly { slot: string; label: string }[];
    readonly shown?: { sequenceId: number; timestampUs: number };
    readonly playing: boolean;
    readonly paused?: boolean;
  };
  subscribe(listener: () => void): () => void;
  seek?(frame: number): void;
  shownBySlot(slot: string): LaneFrame | undefined;
  subscribeShown(listener: () => void): () => void;
  /** Optional subscription to entity snapshot index revisions (live streams). */
  subscribeSnapshots?(listener: (revision: number) => void): () => void;
}

/** The signal expires even if the same viewer id is immediately reused. */
export type OpenSource = SceneSource & { signal: AbortSignal };

const sources = new Map<number, OpenSource>();
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

/** Registers an open viewer as a scene source while it plays; returns the cleanup callback. */
export function registerSceneSource(source: SceneSource): () => void {
  const controller = new AbortController();
  const open = { ...source, signal: controller.signal };
  sources.set(source.viewer, open);
  notify();
  return () => {
    controller.abort();
    if (sources.get(source.viewer) === open) {
      sources.delete(source.viewer);
      notify();
    }
  };
}

/** Returns all currently registered open scene sources. */
export function allSceneSources(): readonly SceneSource[] {
  return [...sources.values()];
}

/** The source registered for this viewer, if it is ready. */
export function sceneSource(viewer: number | undefined): OpenSource | undefined {
  return viewer === undefined ? undefined : sources.get(viewer);
}

/** Subscribes to open/close changes in the registered scene sources. */
export function subscribeSceneSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
