import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAddBookmark, useSeekRequest } from "../bookmarks/viewerLink";
import { ExportDialog, ExportNotice } from "../export/ExportDialog";
import { choicesOf } from "../export/lanes";
import { Icon } from "../kit/Icon";
import { NoticeList } from "../kit/NoticeList";
import { Popover } from "../kit/Popover";
import { useAllowed, useSessionId } from "../session/session";
import { isPluginCommand } from "../client/commands";
import { useSettings } from "../client/settings";
import { useHeaderDetails } from "../viewer/actions";
import { usePluginCommands } from "../plugins/listing";
import { RunCommandContext } from "../plugins/RunDialog";
import { bindViewer, type BoundViewer } from "../viewer/bound";
import { registerExport } from "../viewer/exportTargets";
import type { Hidden } from "../viewer/hidden";
import type { Viewport } from "../lanes/contract";
import type { InspectorMemory } from "../inspect/fields";
import { HIDE_LANE, laneContextEntries, OFFLINE_LANE_COMMANDS } from "../lanes/laneContextMenu";
import { FrameDisplay, type FrameControls } from "./FrameDisplay";
import { offlineSnapshots } from "./offlineSnapshots";
import { Opening } from "./PlaybackStatus";
import type { Geometry } from "./renderer";
import type { PlaybackStream } from "./stream";
import { Transport } from "./Transport";

/** One entry's pane once its stream exists: the lanes, transport and tools while it is ready, else why not. */
export function Playback({
  stream,
  viewer,
  item,
  name,
  title,
  entry,
  hidden,
  canChange,
  onHideLane,
  viewport,
  onViewport,
  onDrawn,
  inspector,
  onInspector,
}: {
  stream: PlaybackStream;
  /** The id of the pane's viewer, which its export is offered under. */
  viewer: number;
  item: string;
  name: string;
  title: string;
  entry: string;
  hidden: Hidden;
  canChange: boolean;
  onHideLane?: (label: string) => void;
  viewport: Viewport;
  /** Asks for another viewport; absent when this window may not zoom or pan. */
  onViewport?: (viewport: Viewport) => void;
  /** Called with the geometry of the pictures after every draw. */
  onDrawn?: (geometry: Geometry) => void;
  inspector: InspectorMemory;
  onInspector: (memory: InspectorMemory) => void;
}) {
  const view = useSyncExternalStore(stream.subscribe, stream.getSnapshot);
  const { shortcuts } = useSettings();
  const allowed = useAllowed();
  const plugins = usePluginCommands();
  const runCommand = useContext(RunCommandContext);
  // Export is open, for every lane or for the one the lane menu was used on.
  const [exporting, setExporting] = useState<{ lane: number | null } | null>(null);
  const [waiting, setWaiting] = useState(false);
  // One switch for every lane; it lives here so it stays across entries.
  const [info, setInfo] = useState(false);
  // An export covers the lanes the action is for; while a catalog of one is loading it only says so and starts nothing.
  const exportLane = useCallback(
    (lane: number | null) => {
      const current = stream.getSnapshot();
      if (current.status !== "ready") return;
      const covered = choicesOf(current.lanes).filter((c) => lane === null || c.lane === lane);
      if (covered.length === 0) return;
      if (covered.some((choice) => choice.cold === "loading")) {
        setWaiting(true);
        return;
      }
      stream.pause();
      setExporting({ lane });
    },
    [stream],
  );
  const ready = view.status === "ready";
  useEffect(
    () => (ready ? registerExport(viewer, item, entry, () => exportLane(null)) : undefined),
    [ready, viewer, item, entry, exportLane],
  );
  useHeaderDetails(view.details);
  // The plugin views the sidebar shows drive this viewer while it plays.
  const bound = useMemo<BoundViewer>(
    () => ({ viewer, item, entry, stream }),
    [viewer, item, entry, stream],
  );
  useEffect(() => (ready ? bindViewer(bound) : undefined), [ready, bound]);
  const sessionId = useSessionId();
  const snapshots = useMemo(
    () => (sessionId ? offlineSnapshots(stream, sessionId, entry) : undefined),
    [sessionId, entry, stream],
  );
  const addBookmark = useAddBookmark(stream, item, entry);
  useSeekRequest(stream, view.status, entry);
  const actions = useCallback(
    ({ reveal }: FrameControls) => {
      const revealing = (act: () => void) => () => {
        reveal();
        act();
      };
      return {
        "play-pause": revealing(() => stream.togglePlay()),
        "step-forward": revealing(() => stream.step(1)),
        "step-back": revealing(() => stream.step(-1)),
        "step-forward-10": revealing(() => stream.step(10)),
        "step-back-10": revealing(() => stream.step(-10)),
        "speed-up": revealing(() => stream.stepSpeed(1)),
        "speed-down": revealing(() => stream.stepSpeed(-1)),
        "info-overlay": () => setInfo((shown) => !shown),
        "export-video": () => exportLane(null),
        "add-bookmark": addBookmark,
      };
    },
    [stream, exportLane, addBookmark],
  );
  return (
    <FrameDisplay
      source={stream}
      view={view}
      viewer={viewer}
      item={item}
      entry={entry}
      name={name}
      title={title}
      hidden={hidden}
      info={info}
      onHideLane={onHideLane}
      onExport={allowed.host ? exportLane : undefined}
      viewport={viewport}
      onViewport={onViewport}
      onDrawn={onDrawn}
      inspector={inspector}
      onInspector={onInspector}
      canSeek={canChange}
      snapshots={snapshots}
      actions={actions}
      menu={(lane) => {
        const cold = choicesOf(view.lanes).find((choice) => choice.lane === lane)?.cold;
        return laneContextEntries(
          OFFLINE_LANE_COMMANDS,
          allowed,
          shortcuts,
          onHideLane !== undefined,
          !!cold,
          plugins,
        );
      }}
      onMenu={(id, lane) => {
        if (id === HIDE_LANE) {
          if (lane !== null) onHideLane?.(view.lanes[lane].label);
        } else if (id === "export-video") exportLane(lane);
        else if (isPluginCommand(id))
          runCommand(id, { item, entry, slot: lane === null ? undefined : view.lanes[lane].slot });
        else return false;
        return true;
      }}
      bar={(tools) => (
        <Transport controls={stream} view={view} disabled={!canChange} tools={tools} />
      )}
      waiting={<Opening view={view} name={name} />}
      overlay={
        view.warnings.length > 0 && (
          <div data-keeps-chrome="warnings" className="absolute top-0 right-0 p-s">
            <div className="rounded-control bg-canvas-scrim">
              <Popover
                onCanvas
                label={`${name}: warnings`}
                trigger={<Icon name="triangle-alert" />}
                className="size-row justify-center"
              >
                <NoticeList notices={view.warnings.map((problem) => ({ problem }))} />
              </Popover>
            </div>
          </div>
        )
      }
    >
      {waiting && <ExportNotice onClose={() => setWaiting(false)} />}
      {exporting && (
        <ExportDialog
          only={exporting.lane ?? undefined}
          jobs={stream.exports}
          view={view}
          name={name}
          onClose={() => setExporting(null)}
        />
      )}
    </FrameDisplay>
  );
}
