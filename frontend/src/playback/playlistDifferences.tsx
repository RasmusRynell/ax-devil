import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { IconButton } from "../kit/IconButton";
import type { Recording } from "./DifferenceNavigation";
import type { ScanResult } from "./differenceScan";
import type { PlaybackView } from "./view";

type Direction = "previous" | "next";

/** Visible neighbours in the active playlist, using the playlist's ordinary entry selection. */
export const PlaylistSteps = createContext<{
  entry: string;
  previous?: string;
  next?: string;
  choose: (entry: string) => void;
} | null>(null);

/** Continue across confirmed empty videos only. Never act on the outgoing stream's result. */
export function usePlaylistDifferences(
  recording: Recording | undefined,
  status: PlaybackView["status"],
  enabled: boolean,
  blocked: boolean,
  result: ScanResult | null,
) {
  const playlist = useContext(PlaylistSteps);
  const [trip, setTrip] = useState<{
    from: Recording;
    target: string;
    direction: Direction;
  } | null>(null);
  const step = useCallback(
    (direction: Direction) => {
      const target = playlist?.[direction];
      if (!target || !playlist || !recording) return;
      setTrip({ from: recording, target, direction });
      playlist.choose(target);
    },
    [playlist, recording],
  );
  // The entry changes one render before VideoViewer replaces its stream.
  const arrived =
    enabled &&
    trip &&
    playlist?.entry === trip.target &&
    recording !== trip.from &&
    status === "ready";
  useEffect(() => {
    if (arrived) recording?.pause();
  }, [arrived, recording]);
  useEffect(() => {
    if (!trip) return;
    if (!enabled || !recording || playlist?.entry !== trip.target || status === "failed") {
      setTrip(null);
      return;
    }
    if (!arrived) return;
    if (blocked || (result && "status" in result)) {
      setTrip(null);
      return;
    }
    if (!result || !("runs" in result)) return;
    const { direction } = trip;
    const run = direction === "next" ? result.runs[0] : result.runs.at(-1);
    if (!run && playlist[direction]) {
      step(direction);
      return;
    }
    setTrip(null);
    if (run) {
      if (recording.getSnapshot().playing) recording.pause();
      recording.seek(run.start);
    }
  }, [trip, recording, playlist, status, enabled, blocked, result, arrived, step]);

  return (direction: Direction) =>
    playlist && (
      <IconButton
        icon={direction === "next" ? "step-forward" : "step-back"}
        label={
          direction === "next"
            ? "First difference in next video"
            : "Last difference in previous video"
        }
        data-cursor-id={`transport:${direction}-video-difference`}
        disabled={!enabled || !!trip || !playlist[direction]}
        onClick={() => step(direction)}
      />
    );
}
