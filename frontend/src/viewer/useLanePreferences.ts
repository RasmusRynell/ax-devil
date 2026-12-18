import { useCallback, useMemo, useRef } from "react";
import { useSettings } from "../client/settings";
import type { LanePolicyWire } from "../generated/api";
import type { LaneSettings } from "../lanes/contract";
import { savedDefaults } from "../lanes/lanes";
import type { StreamDeps } from "../playback/streamDeps";
import { useCan, useCommand } from "../session/session";

/** What a new stream's lanes are given; see `StreamDeps`. */
export type LaneSeeds = Pick<StreamDeps, "lanes" | "defaultCatalog" | "savedDefaults" | "onPolicy">;

/**
 * The lane preferences a viewer carries across its streams: a new stream's lanes start from those of the stream it
 * replaced, by position, and from the user's defaults as they are when the lanes open; a changed matching goes to
 * `onPolicy` as it is then. Both functions are stable.
 */
export function useLanePreferences(onPolicy?: (slot: string, policy: LanePolicyWire) => void): {
  seeds: () => LaneSeeds;
  keep: (stream: { laneSettings(): readonly LaneSettings[] }) => void;
} {
  const { values } = useSettings();
  const latest = useRef({ values, onPolicy });
  latest.current = { values, onPolicy };
  const prior = useRef<readonly LaneSettings[]>([]);
  return useMemo(
    () => ({
      seeds: () => ({
        lanes: prior.current,
        defaultCatalog: () => (latest.current.values["overlays.default_catalog"] as string) || null,
        savedDefaults: () => savedDefaults(latest.current.values),
        onPolicy: (slot, policy) => latest.current.onPolicy?.(slot, policy),
      }),
      keep: (stream) => {
        const lanes = stream.laneSettings();
        if (lanes.length > 0) prior.current = lanes;
      },
    }),
    [],
  );
}

/** Keeps a lane's matching by its slot in `item`'s recipe; absent when this seat may not change content. */
export function useLaneMatching(item: string) {
  const command = useCommand();
  const changes = useCan("content");
  const keep = useCallback(
    (slot: string, policy: LanePolicyWire) =>
      void command({
        type: "content",
        command: { type: "setLaneMatching", item, slot, policy },
      }).catch(() => undefined),
    [command, item],
  );
  return changes ? keep : undefined;
}
