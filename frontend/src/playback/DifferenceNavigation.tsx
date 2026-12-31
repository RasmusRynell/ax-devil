import { useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "../client/settings";
import { IconButton } from "../kit/IconButton";
import type { useDifferences } from "../lanes/LaneMenuDiff";
import type { LaneState } from "../lanes/lanes";
import type { ViewerActions } from "../viewer/actions";
import { awaitingMasks, watchMasks, type DifferenceFilter } from "./differenceMasks";
import { differencePosition, scanDifferences, type ScanResult } from "./differenceScan";
import { usePlaylistDifferences } from "./playlistDifferences";
import type { PlaybackStream } from "./stream";
import type { PlaybackView } from "./view";

export type Recording = Pick<PlaybackStream, "files" | "getSnapshot" | "pause" | "seek" | "shown">;

function basis(lane?: LaneState) {
  const status = lane?.status;
  if (!status || status === "plain" || status.status === "Loading") return "loading";
  if (status.status === "Failed" || status.ingest.state === "Incomplete") return "failed";
  if (status.ingest.state === "Reading") return "loading";
  return `${lane.source}:${status.data_revision}:${lane.policyRevision}`;
}

/** Keep scan results scoped to one recording, lane pair, timing and comparison rule set. */
export function useDifferenceNavigation(
  recording: Recording | undefined,
  view: PlaybackView,
  diff: ReturnType<typeof useDifferences>,
  canSeek: boolean,
) {
  const { shortcuts } = useSettings();
  const { comparison, enabled, following } = diff;
  const a = basis(comparison ? view.lanes[comparison.a] : undefined);
  const b = basis(comparison ? view.lanes[comparison.b] : undefined);
  const count = view.status === "ready" ? view.frameCount : 0;
  const scan = useMemo(() => {
    if (
      !recording ||
      !comparison ||
      !count ||
      following ||
      a === "failed" ||
      b === "failed" ||
      a === "loading" ||
      b === "loading"
    )
      return null;
    return { recording, comparison, count, a, b };
  }, [recording, comparison, count, following, a, b]);
  const masks = useRef<ReturnType<typeof watchMasks> | null>(null);
  const [cached, setCached] = useState<{
    scan: typeof scan;
    result: DifferenceFilter | string;
  } | null>(null);
  const frame = view.shown?.sequenceId ?? view.playhead;
  useEffect(() => {
    setCached(null);
    if (!scan) return;
    const watcher = watchMasks(scan.recording.files, scan.comparison, scan.count, (result) =>
      setCached({ scan, result }),
    );
    masks.current = watcher;
    return () => {
      watcher.stop();
      masks.current = null;
    };
  }, [scan]);
  useEffect(() => masks.current?.show(frame), [scan, frame]);
  const maskResult = scan && cached?.scan === scan ? cached.result : undefined;
  const filter = useMemo(
    () =>
      scan && typeof maskResult !== "string"
        ? (maskResult ?? awaitingMasks(scan.comparison))
        : undefined,
    [scan, maskResult],
  );
  const [answer, setAnswer] = useState<{ scan: typeof scan; result: ScanResult } | null>(null);
  useEffect(() => {
    setAnswer(null);
    if (!scan) return;
    let cancel: (() => void) | undefined;
    const timer = setTimeout(() => {
      cancel = scanDifferences(scan.recording.files, scan.comparison, scan.count, (result) =>
        setAnswer({ scan, result }),
      );
    }, 150);
    return () => {
      clearTimeout(timer);
      cancel?.();
    };
  }, [scan]);
  const result = scan && answer?.scan === scan ? answer.result : null;
  const runs = result && "runs" in result ? result.runs : null;
  const failed = a === "failed" || b === "failed";
  const videoButton = usePlaylistDifferences(
    recording,
    view.status,
    enabled && canSeek && !following,
    !comparison || failed || !!view.frameError || typeof maskResult === "string",
    result,
  );
  const actions = useMemo((): ViewerActions => {
    if (!recording || !runs?.length || !canSeek) return {};
    const jump = (direction: "next" | "previous") => {
      const { playing, shown, playhead } = recording.getSnapshot();
      const target = differencePosition(runs, playing && shown ? shown.sequenceId : playhead)[
        direction
      ];
      if (target === undefined) return;
      recording.pause();
      recording.seek(target);
    };
    return { "next-difference": () => jump("next"), "previous-difference": () => jump("previous") };
  }, [recording, runs, canSeek]);
  if (!recording || !enabled)
    return { actions, bar: null, filter, runs: null, status: null, failed: false };
  const summary = () => {
    if (following) return "Not available while following";
    if (!comparison) return "Comparison pair missing";
    if (failed) return "Overlay incomplete or failed";
    if (!scan) return "Reading overlays…";
    if (typeof maskResult === "string") return maskResult;
    if (!result) return "Scanning…";
    if ("status" in result) return result.status;
    if ("progress" in result) return `Scanning ${result.progress}%`;
    const total = result.runs.length;
    if (!total) return "No differences";
    const { current } = differencePosition(result.runs, view.shown?.sequenceId ?? view.playhead);
    return current
      ? `Difference ${current} of ${total}`
      : `${total} difference${total === 1 ? "" : "s"}`;
  };
  const status = summary();
  const bar = (
    <div className="flex shrink-0 items-center justify-center gap-s bg-surface text-small text-fg">
      {videoButton("previous")}
      <IconButton
        icon="chevron-left"
        label="Previous difference"
        data-cursor-id="transport:previous-difference"
        shortcut={shortcuts["previous-difference"]}
        disabled={!actions["previous-difference"]}
        onClick={actions["previous-difference"]}
      />
      <span role="status" title={status} className="truncate tabular-nums">
        {status}
      </span>
      <IconButton
        icon="chevron-right"
        label="Next difference"
        data-cursor-id="transport:next-difference"
        shortcut={shortcuts["next-difference"]}
        disabled={!actions["next-difference"]}
        onClick={actions["next-difference"]}
      />
      {videoButton("next")}
      <IconButton
        icon="x"
        label="Turn off differences"
        data-cursor-id="transport:close-diff"
        onClick={diff.disable}
      />
    </div>
  );
  return {
    actions,
    bar,
    filter,
    runs,
    status,
    failed: failed || typeof maskResult === "string" || !!(result && "status" in result),
  };
}
