import { apiFetch } from "../client/api";
import type { ErrorWire, ItemState } from "../generated/api";
import type { LaneFrame } from "../lanes/contract";
import { laneNames } from "./viewer";
import {
  allSceneSources,
  sceneSource,
  subscribeSceneSources,
  type SceneSource,
} from "../viewer/sceneSources";
import {
  PluginRefusal,
  type BusEntity,
  type EntitySnapshotResult,
  type PluginSource,
  type Refusal,
  type SceneWatchTarget,
  type SnapshotResult,
} from "./types";

/** Maps an HTTP error status from a binary backend endpoint to a plugin refusal. */
export function refusalFromStatus(status: number, reason: string): PluginRefusal {
  const code: Refusal =
    status === 404
      ? "not_found"
      : status === 413
        ? "too_large"
        : status === 400
          ? "invalid"
          : status === 403
            ? "refused"
            : "failed";
  return new PluginRefusal(code, reason);
}

/** Extracts a user-facing error reason from a failed fetch response (JSON `ErrorWire` or plain text). */
export async function readErrorReason(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(body) as ErrorWire;
    if (parsed.reason) return parsed.reason;
  } catch {
    if (body) return body;
  }
  return response.statusText || `HTTP ${response.status}`;
}

/** Lists resolved workspace media sources (live cameras and videos) without paths or credentials. */
export function listWorkspaceSources(items: readonly ItemState[]): PluginSource[] {
  const open = new Map<string, SceneSource[]>();
  for (const source of allSceneSources()) {
    const group = open.get(source.item) ?? [];
    group.push(source);
    open.set(source.item, group);
  }
  const out: PluginSource[] = [];
  for (const item of items) {
    if (item.resolution.status !== "Resolved") continue;
    const { content } = item.resolution;
    const kind = content.kind === "LiveVideo" ? "live" : "video";
    const shared = { item: item.id, label: item.label, kind } as const;
    const views = open.get(item.id);
    if (views) {
      for (const source of views) {
        out.push({
          ...shared,
          entry: source.entry,
          viewer: source.viewer,
          open: true,
          lanes: laneNames(source),
        });
      }
    } else {
      const entry =
        content.kind === "LiveVideo"
          ? item.id
          : content.kind === "SeekableVideo"
            ? content.entry.id
            : content.entries[0]?.id;
      if (!entry) continue;
      const lanes =
        content.kind === "LiveVideo"
          ? [{ slot: content.slot, label: content.lanes[0] ?? "Live" }]
          : [];
      out.push({ ...shared, entry, viewer: null, open: false, lanes });
    }
  }
  return out;
}

function sourceEntry(items: readonly ItemState[], itemId: string, entry?: string) {
  const found = items.find(({ id }) => id === itemId);
  if (!found || found.resolution.status !== "Resolved") {
    throw new PluginRefusal("not_found", `No resolved source ${itemId}`);
  }
  const { content } = found.resolution;
  let id: string | undefined;
  if (content.kind === "LiveVideo") id = itemId;
  else if (content.kind === "SeekableVideo") id = content.entry.id;
  else {
    if (entry === undefined) {
      const open = new Set(
        allSceneSources()
          .filter((s) => s.item === itemId)
          .map((s) => s.entry),
      );
      if (open.size > 1)
        throw new PluginRefusal("invalid", "Choose an entry when several are open");
      entry = open.values().next().value ?? content.entries[0]?.id;
    }
    id = content.entries.find((candidate) => candidate.id === entry)?.id;
  }
  if (!id || (entry !== undefined && entry !== id)) {
    throw new PluginRefusal("not_found", `No such entry in source ${itemId}`);
  }
  return { live: content.kind === "LiveVideo", id };
}

/** Fetches a JPEG snapshot for a resolved workspace media source, validating `entry` when given. */
export async function fetchSourceSnapshot(
  items: readonly ItemState[],
  sessionId: string | null,
  itemId: string,
  entry: string | undefined,
  signal: AbortSignal,
): Promise<SnapshotResult> {
  const target = sourceEntry(items, itemId, entry);
  let url: string;
  if (target.live) {
    url = `/api/live/snapshot/${encodeURIComponent(itemId)}`;
  } else {
    if (!sessionId) throw new PluginRefusal("not_found", "No active session");
    url = `/api/thumbnail?${new URLSearchParams({ session: sessionId, entry: target.id })}`;
  }
  const response = await apiFetch(url, { signal });
  if (!response.ok) {
    throw refusalFromStatus(response.status, await readErrorReason(response));
  }
  const bytes = await response.arrayBuffer();
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
  return { bytes, mime };
}

/** Fetches the newest stored picture for `entity` on a resolved workspace media source, or `null` when none exists. */
export async function fetchEntitySnapshot(
  items: readonly ItemState[],
  sessionId: string | null,
  itemId: string,
  entry: string | undefined,
  entity: string,
  slot: string | undefined,
  signal: AbortSignal,
): Promise<EntitySnapshotResult | null> {
  if (!sessionId) throw new PluginRefusal("not_found", "No active session");
  const { id: targetEntry } = sourceEntry(items, itemId, entry);
  const query = new URLSearchParams({ session: sessionId, entry: targetEntry, entity });
  if (slot !== undefined) query.set("slot", slot);
  const response = await apiFetch(`/api/entity-snapshot?${query}`, { signal });
  if (response.status === 404 || response.status === 503) return null;
  if (!response.ok) {
    throw refusalFromStatus(response.status, await readErrorReason(response));
  }
  const bytes = await response.arrayBuffer();
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
  const timestampUs = Number(response.headers.get("x-snapshot-timestamp-us") ?? "0") || 0;
  return { bytes, mime, timestampUs };
}

/** Reads every entity with a finite bounding box from `frame`'s columnar SampleView. */
function extractEntities(frame: LaneFrame | undefined): BusEntity[] {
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

/** Each subscription stays pinned to its original viewer, entry and lane. */
export function watchSceneSources(
  targets: readonly SceneWatchTarget[],
  onScene: (target: SceneWatchTarget, entities: readonly BusEntity[]) => void,
  onSnapshots?: (target: SceneWatchTarget, revision: number) => void,
): () => void {
  const watches = targets.map(({ viewer, item, entry, slot }) => {
    const target = { viewer, item, entry, slot };
    let attached: SceneSource | null | undefined;
    let stop = () => {};
    const sync = () => {
      const source = sceneSource(viewer);
      const current = source?.item === item && source.entry === entry ? source : null;
      if (attached === current) return;
      stop();
      attached = current;
      const emit = () => onScene({ ...target }, extractEntities(current?.shownBySlot(slot)));
      const stopShown = current?.subscribeShown(emit);
      const stopSnapshots =
        onSnapshots &&
        current?.subscribeSnapshots?.((revision) => onSnapshots({ ...target }, revision));
      stop = () => {
        stopShown?.();
        stopSnapshots?.();
      };
      emit();
    };
    return { sync, dispose: () => stop() };
  });
  const sync = () => {
    for (const watch of watches) watch.sync();
  };
  const unsubscribe = subscribeSceneSources(sync);
  sync();
  return () => {
    unsubscribe();
    for (const watch of watches) watch.dispose();
  };
}
