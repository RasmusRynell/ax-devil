import { apiFetch } from "../client/api";
import type { ErrorWire, ItemState } from "../generated/api";
import {
  allSceneSources,
  extractEntities,
  sceneSourceFor,
  subscribeSceneSources,
  type BusEntity,
  type SceneSource,
} from "../viewer/sceneSources";
import {
  PluginRefusal,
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
  const openByItem = new Map<string, SceneSource>();
  for (const src of allSceneSources()) {
    if (!openByItem.has(src.item)) openByItem.set(src.item, src);
  }
  const out: PluginSource[] = [];
  for (const item of items) {
    if (item.resolution.status !== "Resolved") continue;
    const { content } = item.resolution;
    const openSrc = openByItem.get(item.id);
    if (content.kind === "LiveVideo") {
      out.push({
        item: item.id,
        entry: item.id,
        label: item.label,
        kind: "live",
        open: openSrc !== undefined,
        lanes: openSrc
          ? openSrc.lanes()
          : [{ slot: content.slot, label: content.lanes[0] ?? "Live" }],
      });
    } else if (content.kind === "SeekableVideo") {
      out.push({
        item: item.id,
        entry: content.entry.id,
        label: item.label,
        kind: "video",
        open: openSrc !== undefined,
        lanes: openSrc ? openSrc.lanes() : [],
      });
    } else if (content.kind === "Playlist") {
      const entry = openSrc?.entry ?? content.entries[0]?.id;
      if (!entry) continue;
      out.push({
        item: item.id,
        entry,
        label: item.label,
        kind: "video",
        open: openSrc !== undefined,
        lanes: openSrc ? openSrc.lanes() : [],
      });
    }
  }
  return out;
}

/** Fetches a JPEG snapshot for a resolved workspace media source, validating `entry` when given. */
export async function fetchSourceSnapshot(
  items: readonly ItemState[],
  sessionId: string | null,
  itemId: string,
  entry: string | undefined,
  signal: AbortSignal,
): Promise<SnapshotResult> {
  const found = items.find(({ id }) => id === itemId);
  if (!found || found.resolution.status !== "Resolved") {
    throw new PluginRefusal("not_found", `No resolved source ${itemId}`);
  }
  const { content } = found.resolution;
  let url: string;
  if (content.kind === "LiveVideo") {
    if (entry !== undefined && entry !== itemId) {
      throw new PluginRefusal("not_found", `No entry ${entry} in source ${itemId}`);
    }
    url = `/api/live/snapshot/${encodeURIComponent(itemId)}`;
  } else {
    let targetEntry: string | undefined;
    if (content.kind === "SeekableVideo") {
      if (entry !== undefined && entry !== content.entry.id) {
        throw new PluginRefusal("not_found", `No entry ${entry} in source ${itemId}`);
      }
      targetEntry = content.entry.id;
    } else {
      const openEntry = sceneSourceFor(itemId)?.entry;
      const defaultEntry =
        (openEntry && content.entries.find(({ id }) => id === openEntry)?.id) ||
        content.entries[0]?.id;
      targetEntry = entry ? content.entries.find(({ id }) => id === entry)?.id : defaultEntry;
    }
    if (!targetEntry || !sessionId) {
      throw new PluginRefusal("not_found", "No snapshot available for this source");
    }
    url = `/api/thumbnail?${new URLSearchParams({ session: sessionId, entry: targetEntry })}`;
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
  const found = items.find(({ id }) => id === itemId);
  if (!found || found.resolution.status !== "Resolved") {
    throw new PluginRefusal("not_found", `No resolved source ${itemId}`);
  }
  const { content } = found.resolution;
  let targetEntry: string | undefined;
  if (content.kind === "LiveVideo") {
    if (entry !== undefined && entry !== itemId) {
      throw new PluginRefusal("not_found", `No entry ${entry} in source ${itemId}`);
    }
    targetEntry = itemId;
  } else if (content.kind === "SeekableVideo") {
    if (entry !== undefined && entry !== content.entry.id) {
      throw new PluginRefusal("not_found", `No entry ${entry} in source ${itemId}`);
    }
    targetEntry = content.entry.id;
  } else {
    const openEntry = sceneSourceFor(itemId)?.entry;
    const defaultEntry =
      (openEntry && content.entries.find(({ id }) => id === openEntry)?.id) ||
      content.entries[0]?.id;
    targetEntry = entry ? content.entries.find(({ id }) => id === entry)?.id : defaultEntry;
  }
  if (!targetEntry) {
    throw new PluginRefusal("not_found", "No entry available for this source");
  }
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

/** Subscribes to currently presented entities for a set of `(item, slot)` workspace sources. */
export function watchSceneSources(
  targets: readonly SceneWatchTarget[],
  onScene: (item: string, slot: string, entities: readonly BusEntity[]) => void,
  onSnapshots?: (item: string, revision: number) => void,
): () => void {
  const slotsByItem = new Map<string, string[]>();
  for (const { item, slot } of targets) {
    const list = slotsByItem.get(item) ?? [];
    list.push(slot);
    slotsByItem.set(item, list);
  }
  const attached = new Map<string, { src: SceneSource; unsub: () => void }>();
  const emit = (item: string, src: SceneSource | undefined) => {
    for (const slot of slotsByItem.get(item) ?? []) {
      onScene(item, slot, src ? extractEntities(src.shownBySlot(slot)) : []);
    }
  };
  const sync = () => {
    for (const [item] of slotsByItem) {
      const current = sceneSourceFor(item);
      const prev = attached.get(item);
      if (prev && prev.src === current) continue;
      if (prev) {
        prev.unsub();
        attached.delete(item);
      }
      if (current) {
        const unsubShown = current.subscribeShown(() => emit(item, current));
        const unsubSnaps =
          onSnapshots && current.subscribeSnapshots
            ? current.subscribeSnapshots((revision) => onSnapshots(item, revision))
            : undefined;
        attached.set(item, {
          src: current,
          unsub: () => {
            unsubShown();
            unsubSnaps?.();
          },
        });
        emit(item, current);
      } else {
        emit(item, undefined);
      }
    }
  };
  const unsubRegistry = subscribeSceneSources(sync);
  sync();
  return () => {
    unsubRegistry();
    for (const { unsub } of attached.values()) unsub();
    attached.clear();
  };
}
