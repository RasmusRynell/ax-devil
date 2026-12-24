import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../client/api";

/** Identifies where to fetch an entity's snapshot from, with optional live invalidation. */
export type SnapshotSource = {
  /** Active workspace session ID. */
  sessionId: string;
  /** Entry ID (or live item content ID) passed to `/api/entity-snapshot`. */
  entry: string;
  /** Optional lane-to-slot resolver for multi-lane offline entries so identical entity IDs stay scoped to their lane. */
  slotForLane?: (lane: number) => string | undefined;
  /** Optional getter for the current live snapshot revision so newly mounted views do not reuse stale misses. */
  revision?: () => number;
  /** Optional live-stream subscription notified when new snapshots arrive. */
  subscribe?: (listener: (revision: number) => void) => () => void;
};

type CacheEntry = {
  /** Data URL for a loaded snapshot, or `null` when the backend returned 404. */
  url: string | null;
  /** Snapshot revision at which this entry was fetched. */
  revision: number;
};

const MAX_CACHE = 48;
const cache = new Map<string, CacheEntry>();

function toDataUrl(bytes: Uint8Array, mime: string): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return `data:${mime};base64,${btoa(chunks.join(""))}`;
}

function cacheGet(key: string): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function cacheSet(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Clears the shared snapshot data-URL cache (for tests). */
export function clearEntitySnapshotCache(): void {
  cache.clear();
}

/**
 * Fetches the newest cropped snapshot for `entity` from `/api/entity-snapshot`, returning a cached `data:` URL when
 * available or `null` when absent. Uses `data:` URLs to satisfy the app's `img-src 'self' data:` CSP, keeps displaying
 * the previous image while revalidating on live updates, and negative-caches only definitive 404 responses.
 */
export function useEntitySnapshot(
  source: SnapshotSource | undefined,
  entity: string | null,
  lane?: number,
): string | null {
  const [revision, setRevision] = useState(() => source?.revision?.() ?? 0);
  const [loaded, setLoaded] = useState<{ key: string; url: string | null } | null>(null);

  useEffect(() => {
    setRevision(source?.revision?.() ?? 0);
    if (!source?.subscribe) return;
    return source.subscribe((rev) => setRevision(rev));
  }, [source]);

  const slot = lane !== undefined ? source?.slotForLane?.(lane) : undefined;
  const key =
    source && entity ? `${source.sessionId}\0${source.entry}\0${slot ?? ""}\0${entity}` : null;
  const cached = key ? cacheGet(key) : undefined;
  const latestRevRef = useRef(revision);
  latestRevRef.current = revision;
  const revalidateRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!source || !entity || !key) {
      revalidateRef.current = null;
      return;
    }
    const controller = new AbortController();
    let inFlight = false;
    let needsFollowUp = false;

    const runFetch = () => {
      const rev = latestRevRef.current;
      const existing = cacheGet(key);
      if (existing !== undefined && existing.revision === rev) return;
      if (inFlight) {
        needsFollowUp = true;
        return;
      }
      inFlight = true;
      needsFollowUp = false;
      const query = new URLSearchParams({
        session: source.sessionId,
        entry: source.entry,
        entity,
      });
      if (slot !== undefined) query.set("slot", slot);
      void apiFetch(`/api/entity-snapshot?${query}`, { signal: controller.signal })
        .then(async (response) => {
          if (controller.signal.aborted) return;
          if (response.status === 404) {
            cacheSet(key, { url: null, revision: rev });
            setLoaded({ key, url: null });
            return;
          }
          if (!response.ok) return;
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (controller.signal.aborted) return;
          if (bytes.length === 0) {
            cacheSet(key, { url: null, revision: rev });
            setLoaded({ key, url: null });
            return;
          }
          const mime = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/jpeg";
          const url = toDataUrl(bytes, mime);
          cacheSet(key, { url, revision: rev });
          setLoaded({ key, url });
        })
        .catch(() => {
          // Ignore aborts and transient network errors; leave snapshot absent or retain previous image.
        })
        .finally(() => {
          inFlight = false;
          if (!controller.signal.aborted && (needsFollowUp || latestRevRef.current !== rev)) {
            needsFollowUp = false;
            runFetch();
          }
        });
    };

    revalidateRef.current = runFetch;
    runFetch();
    return () => {
      revalidateRef.current = null;
      controller.abort();
    };
  }, [source, entity, slot, key]);

  useEffect(() => {
    revalidateRef.current?.();
  }, [revision]);

  if (!key) return null;
  if (cached) return cached.url;
  return loaded?.key === key ? loaded.url : null;
}
