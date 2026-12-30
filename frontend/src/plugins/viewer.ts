import type { SceneSource } from "../viewer/sceneSources";
import type { PlayheadState, PluginSource, PluginViewer } from "./types";

/** Project only label and slot. The player also holds private lane state and rendering resources. */
export function laneNames(source: SceneSource): PluginSource["lanes"] {
  return source.getSnapshot().lanes.map(({ slot, label }) => ({ slot, label }));
}

/** A failed decode may leave the previous picture on screen while the requested frame advances. */
export function presented(source?: SceneSource): PlayheadState | null {
  if (!source) return null;
  const { shown, playing, paused } = source.getSnapshot();
  if (!shown) return null;
  const { viewer, item, entry } = source;
  return {
    viewer,
    item,
    entry,
    frame: shown.sequenceId,
    timeUs: shown.timestampUs,
    playing: paused === undefined ? playing : !paused,
  };
}

/** The same runtime boundary for a video mount and the current front viewer. */
export function pluginViewer(source: SceneSource, signal: AbortSignal): PluginViewer {
  const { viewer, item, entry } = source;
  return {
    viewer,
    item,
    entry,
    snapshot: () =>
      signal.aborted ? null : { playhead: presented(source), lanes: laneNames(source) },
    onChange(listener) {
      if (signal.aborted) return () => {};
      const stop = source.subscribe(listener);
      signal.addEventListener("abort", stop, { once: true });
      return () => {
        signal.removeEventListener("abort", stop);
        stop();
      };
    },
    seek:
      source.seek &&
      ((frame) => {
        if (!signal.aborted && Number.isSafeInteger(frame) && frame >= 0) source.seek?.(frame);
      }),
  };
}
