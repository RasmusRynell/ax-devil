import { useEffect, useMemo } from "react";
import type { LaneFrame } from "../lanes/contract";
import { registerSceneSource, type SceneSource } from "./sceneSources";

/** What a viewer's stream offers plugin views of the scene it presents. */
export interface SceneFeed {
  getSnapshot(): { readonly lanes: readonly { slot: string; label: string }[] };
  shown(lane: number): LaneFrame | undefined;
  subscribeShown(listener: () => void): () => void;
  subscribeSnapshots?(listener: (revision: number) => void): () => void;
}

/** Registers `feed` as the scene source of `viewer` (showing `entry` of `item`) while `ready`. */
export function useSceneSource(
  feed: SceneFeed,
  viewer: number,
  item: string,
  entry: string,
  ready: boolean,
): void {
  const source = useMemo<SceneSource>(
    () => ({
      viewer,
      item,
      entry,
      lanes: () => feed.getSnapshot().lanes.map(({ slot, label }) => ({ slot, label })),
      shownBySlot(slot) {
        const index = feed.getSnapshot().lanes.findIndex((lane) => lane.slot === slot);
        return index >= 0 ? feed.shown(index) : undefined;
      },
      subscribeShown: (listener) => feed.subscribeShown(listener),
      subscribeSnapshots: feed.subscribeSnapshots?.bind(feed),
    }),
    [viewer, item, entry, feed],
  );
  useEffect(() => (ready ? registerSceneSource(source) : undefined), [ready, source]);
}
