import type { LaneFrame } from "../lanes/contract";

/** One entity extracted from a lane's currently shown sample for plugin views. */
export interface BusEntity {
  id: string;
  className: string | null;
  /** Normalized `[left, top, right, bottom]` in `[0, 1]`. */
  box: [number, number, number, number];
  score: number | null;
  confidence: number | null;
}

/** An open viewer (recorded or live) that can supply its currently presented lane entities. */
export interface SceneSource {
  viewer: number;
  item: string;
  entry: string;
  kind: "video" | "live";
  lanes(): readonly { slot: string; label: string }[];
  shownBySlot(slot: string): LaneFrame | undefined;
  subscribeShown(listener: () => void): () => void;
  /** Optional subscription to entity snapshot index revisions (live streams). */
  subscribeSnapshots?(listener: (revision: number) => void): () => void;
}

/** Reads every entity with a finite bounding box from `frame`'s columnar SampleView. */
export function extractEntities(frame: LaneFrame | undefined): BusEntity[] {
  if (!frame) return [];
  const { columns } = frame;
  const { rows, entityId, classId, box, score, confidence, strings } = columns;
  const out: BusEntity[] = [];
  for (let i = 0; i < rows; i++) {
    const base = i * 4;
    const left = box[base];
    const top = box[base + 1];
    const right = box[base + 2];
    const bottom = box[base + 3];
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(right) ||
      !Number.isFinite(bottom)
    )
      continue;
    const rawId = entityId[i];
    const id = rawId >= 0 ? strings.string(rawId) : String(i);
    const rawClass = classId[i];
    const className = rawClass >= 0 ? strings.string(rawClass) : null;
    const s = score[i];
    const c = confidence[i];
    out.push({
      id,
      className,
      box: [left, top, right, bottom],
      score: Number.isFinite(s) ? s : null,
      confidence: Number.isFinite(c) ? c : null,
    });
  }
  return out;
}

const sources = new Map<number, SceneSource>();
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

/** Registers an open viewer as a scene source while it plays; returns the cleanup callback. */
export function registerSceneSource(source: SceneSource): () => void {
  sources.set(source.viewer, source);
  notify();
  return () => {
    if (sources.get(source.viewer) === source) {
      sources.delete(source.viewer);
      notify();
    }
  };
}

/** Returns all currently registered open scene sources. */
export function allSceneSources(): readonly SceneSource[] {
  return [...sources.values()];
}

/** Finds an open scene source for `item` (and optional `entry`). */
export function sceneSourceFor(item: string, entry?: string): SceneSource | undefined {
  for (const source of sources.values()) {
    if (source.item === item && (entry === undefined || source.entry === entry)) return source;
  }
  return undefined;
}

/** Subscribes to open/close changes in the registered scene sources. */
export function subscribeSceneSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
