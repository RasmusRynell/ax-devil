import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAddBookmark, useSeekRequest } from "../bookmarks/viewerLink";
import { useSettings } from "../client/settings";
import { ExportDialog, ExportNotice } from "../export/ExportDialog";
import { choicesOf } from "../export/lanes";
import { Icon } from "../kit/Icon";
import { NoticeList } from "../kit/NoticeList";
import { Popover } from "../kit/Popover";
import { useAllowed, useDoc, useSessionId } from "../session/session";
import { useHeaderDetails } from "../viewer/actions";
import { bindViewer, type BoundViewer } from "../viewer/bound";
import { registerExport } from "../viewer/exportTargets";
import type { Hidden } from "../viewer/hidden";
import { FrameDisplay } from "./FrameDisplay";
import { offlineSnapshots } from "./offlineSnapshots";
import { Opening } from "./PlaybackStatus";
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
  onCompareLane,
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
  onCompareLane?: React.ComponentProps<typeof FrameDisplay>["onCompareLane"];
}) {
  const view = useSyncExternalStore(stream.subscribe, stream.getSnapshot);
  const { shortcuts } = useSettings();
  const allowed = useAllowed();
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
  const bookmarkGroups = useDoc()?.workspace.bookmarks;
  const bookmarkedFrames = useMemo(() => {
    const match = bookmarkGroups?.find(
      (group) =>
        group.item === item && group.standing.status === "Open" && group.standing.entry === entry,
    );
    return match ? [...new Set(match.bookmarks.map((bookmark) => bookmark.frame))] : [];
  }, [bookmarkGroups, item, entry]);
  useSeekRequest(stream, view.status, entry);
  const actions = useCallback(
    () => ({
      "play-pause": () => stream.togglePlay(),
      "step-forward": () => stream.step(1),
      "step-back": () => stream.step(-1),
      "step-forward-10": () => stream.step(10),
      "step-back-10": () => stream.step(-10),
      "speed-up": () => stream.stepSpeed(1),
      "speed-down": () => stream.stepSpeed(-1),
      "info-overlay": () => setInfo((shown) => !shown),
      "export-video": () => exportLane(null),
      "add-bookmark": addBookmark,
    }),
    [stream, exportLane, addBookmark],
  );
  return (
    <FrameDisplay
      source={stream}
      recording={stream}
      view={view}
      viewer={viewer}
      item={item}
      entry={entry}
      name={name}
      title={title}
      hidden={hidden}
      info={info}
      onHideLane={onHideLane}
      onCompareLane={onCompareLane}
      onExport={allowed.host ? exportLane : undefined}
      snapshots={snapshots}
      actions={actions}
      bar={(tools) => (
        <Transport
          controls={stream}
          view={view}
          disabled={!canChange}
          tools={tools}
          onBookmark={allowed.content ? addBookmark : undefined}
          bookmarkShortcut={shortcuts["add-bookmark"] ?? null}
          bookmarkedFrames={bookmarkedFrames}
          warnings={
            view.warnings.length > 0 && (
              <div data-keeps-chrome="warnings" className="flex shrink-0">
                <Popover
                  onCanvas
                  label={`${name}: warnings`}
                  trigger={<Icon name="triangle-alert" />}
                  className="size-row justify-center"
                >
                  <NoticeList notices={view.warnings.map((problem) => ({ problem }))} />
                </Popover>
              </div>
            )
          }
        />
      )}
      waiting={<Opening view={view} name={name} />}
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
