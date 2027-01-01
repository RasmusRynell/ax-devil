import type { SnapshotSource } from "./entitySnapshot";
import type { PlaybackStream } from "./stream";

// Monotonic revision shared by offline panes so remounts, overlay reloads, and ingest completion invalidate cached entries.
let nextOfflineRevision = 0;

/** The entity snapshot source of an offline `entry`, whose revision moves when a lane's data or ingest state changes. */
export function offlineSnapshots(
  stream: Pick<PlaybackStream, "subscribe" | "getSnapshot">,
  sessionId: string,
  entry: string,
): SnapshotSource {
  let rev = ++nextOfflineRevision;
  const laneSignature = () =>
    stream
      .getSnapshot()
      .lanes.map((lane) => {
        if (lane.status === "plain") return `${lane.slot}:p`;
        if (lane.status.status === "Ready") {
          return `${lane.slot}:r:${lane.status.data_revision}:${lane.status.ingest.state}`;
        }
        return `${lane.slot}:${lane.status.status}`;
      })
      .join("|");
  let signature = laneSignature();
  const listeners = new Set<(revision: number) => void>();
  let unsubscribeStream: (() => void) | null = null;
  const ensureSubscribed = () => {
    if (unsubscribeStream !== null) return;
    unsubscribeStream = stream.subscribe(() => {
      const next = laneSignature();
      if (next === signature) return;
      signature = next;
      rev = ++nextOfflineRevision;
      for (const listener of listeners) {
        listener(rev);
      }
    });
  };
  return {
    sessionId,
    entry,
    slotForLane: (lane) => stream.getSnapshot().lanes[lane]?.slot,
    revision: () => rev,
    subscribe: (listener) => {
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && unsubscribeStream !== null) {
          unsubscribeStream();
          unsubscribeStream = null;
        }
      };
    },
  };
}
