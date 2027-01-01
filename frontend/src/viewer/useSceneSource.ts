import { useEffect, useMemo } from "react";
import type { LaneFrame } from "../lanes/contract";
import { registerSceneSource, type SceneSource } from "./sceneSources";

/** What a viewer's stream offers plugin views of the scene it presents. */
export interface SceneFeed {
  getSnapshot: SceneSource["getSnapshot"];
  subscribe: SceneSource["subscribe"];
  seek(frame: number): void;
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
  canSeek: boolean,
): SceneSource {
  const source = useMemo<SceneSource>(
    () => ({
      viewer,
      item,
      entry,
      getSnapshot: () => feed.getSnapshot(),
      subscribe: (listener) => feed.subscribe(listener),
      seek: canSeek ? (frame) => feed.seek(frame) : undefined,
      shownBySlot(slot) {
        const index = feed.getSnapshot().lanes.findIndex((lane) => lane.slot === slot);
        return index >= 0 ? feed.shown(index) : undefined;
      },
      subscribeShown: (listener) => feed.subscribeShown(listener),
      subscribeSnapshots: feed.subscribeSnapshots?.bind(feed),
    }),
    [viewer, item, entry, feed, canSeek],
  );
  useEffect(() => (ready ? registerSceneSource(source) : undefined), [ready, source]);
  return source;
}
