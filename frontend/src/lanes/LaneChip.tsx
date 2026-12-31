import type { CadenceWire } from "../stream/protocol";
import { Button } from "../kit/Button";
import { Icon } from "../kit/Icon";
import { IconButton } from "../kit/IconButton";
import { NoticeList } from "../kit/NoticeList";
import { Popover } from "../kit/Popover";
import { laneNotices } from "./laneNotices";
import { LaneMenu } from "./LaneMenu";
import { useContext } from "react";
import { DiffContext } from "./LaneMenuDiff";
import { changedControls } from "./LaneMenuFilter";
import type { LaneSettings, LaneState } from "./lanes";
import type { CatalogInfoWire } from "../stream/protocol";

/** What the lane's chip says while the backend parses its overlay file: the lane's place among the lanes when there are several. */
export function parsingMessage(
  label: string,
  { position, count }: { position: number; count: number },
): string {
  return count > 1
    ? `Parsing overlay data (${position}/${count}): ${label}`
    : `Parsing overlay data: ${label}`;
}

/** One set of signals for the selected overlay's controls and for every other picture's compact label. */
export function laneSignals(lane: LaneState) {
  const filters = lane.source === null ? 0 : changedControls(lane);
  const notices = laneNotices(lane);
  const loading = lane.status !== "plain" && lane.status.status === "Loading";
  const parsing =
    loading ||
    (lane.status !== "plain" &&
      lane.status.status === "Ready" &&
      lane.status.ingest.state === "Reading");
  return { filters, notices, parsing, busy: lane.pending || loading };
}

/** The selected picture's actions and status. A plain picture has no overlay settings. */
export function LaneChip({
  lane,
  name = lane.label,
  catalogs,
  cadence,
  onChange,
  onHide,
  fullscreen,
  onFullscreen,
  onApplyAll,
  onReload,
  onDismissCatalogAction,
  onExport,
  onCanvas = false,
  hideName = false,
  live = false,
  stage,
}: {
  lane: LaneState;
  name?: string;
  catalogs: readonly CatalogInfoWire[];
  /** How evenly the video's frames are spaced, for the lane's timing. */
  cadence: CadenceWire | null;
  onChange: (change: Partial<LaneSettings>) => void;
  onHide?: () => void;
  fullscreen?: boolean;
  onFullscreen?: () => void;
  onApplyAll?: () => void;
  onReload?: () => void;
  /** Dismisses the action-only Apply refusal. */
  onDismissCatalogAction?: () => void;
  /** Adds Export Video to the menu; see `LaneMenu`. */
  onExport?: { run: () => void; waits: boolean };
  onCanvas?: boolean;
  hideName?: boolean;
  /** The lane is live: its menu shows no alignment. */
  live?: boolean;
  /** Where the lane is among the lanes shown; while the backend reads its file the chip names that stage. */
  stage?: { position: number; count: number };
}) {
  const showName = !hideName;
  const diff = useContext(DiffContext);
  const { filters, notices, busy, parsing } = laneSignals(lane);
  const filtered = `${name}: filtered (${filters} changed)`;
  // The lane's file is being parsed: the chip says which, in place of the lane's name, which the message holds.
  const named = parsing && !live && stage !== undefined;
  const status = named ? parsingMessage(name, stage) : busy ? "Loading…" : null;
  return (
    <div
      className={`flex h-row min-w-0 items-center text-aside ${onCanvas ? "text-on-canvas" : "text-fg"}`}
    >
      {showName && !named && (
        <span title={name} dir="rtl" className="min-w-0 truncate px-s text-left font-medium">
          <bdi>{name}</bdi>
        </span>
      )}
      {status && (
        <span
          role="status"
          title={status}
          className={`${showName && !named ? "" : "pl-m "}min-w-0 truncate pr-m ${onCanvas ? "text-on-canvas-muted" : "text-muted"}`}
        >
          {status}
        </span>
      )}
      {/* The buttons keep their size while a long name or message truncates. */}
      <div className="ml-auto flex shrink-0 items-center">
        {diff?.active && (
          <span
            className="px-s text-small"
            role="img"
            aria-label={`${name}: differences only`}
            title={`Differences only: ${diff.peers.find(([slot]) => slot === diff.peer)?.[1]}`}
          >
            Diff
          </span>
        )}
        {filters > 0 && (
          <span
            role="img"
            aria-label={filtered}
            title={filtered}
            className={`inline-flex items-center gap-xs rounded-control px-s text-small ${onCanvas ? "bg-canvas-accent/25 text-on-canvas" : "bg-accent/15 text-fg"}`}
          >
            <Icon name="funnel" />
            {filters}
          </span>
        )}
        {notices.length > 0 && (
          <Popover
            onCanvas={onCanvas}
            label={`${name}: errors`}
            trigger={
              <span
                className={`inline-flex items-center gap-xs text-small tabular-nums ${onCanvas ? "text-on-canvas-danger" : "text-danger"}`}
              >
                <Icon name="triangle-alert" />
                {notices.length}
              </span>
            }
            className="h-row justify-center px-s"
          >
            <div className="flex flex-col items-start gap-m">
              <NoticeList notices={notices} />
              {lane.catalogActionProblem && onDismissCatalogAction && (
                <Button size="small" onClick={onDismissCatalogAction}>
                  Dismiss
                </Button>
              )}
            </div>
          </Popover>
        )}
        {lane.source !== null && (
          <Popover
            onCanvas={onCanvas}
            label={`${name}: settings`}
            trigger={<Icon name="sliders-horizontal" />}
            className="size-row justify-center"
          >
            {(close) => (
              <LaneMenu
                lane={lane}
                name={name}
                catalogs={catalogs}
                cadence={cadence}
                live={live}
                onChange={onChange}
                onApplyAll={
                  onApplyAll &&
                  (() => {
                    close();
                    onApplyAll();
                  })
                }
                onReload={onReload}
                onClose={close}
                onExport={
                  onExport && {
                    waits: onExport.waits,
                    run: () => {
                      close();
                      onExport.run();
                    },
                  }
                }
                onHide={
                  onHide &&
                  (() => {
                    close();
                    onHide();
                  })
                }
              />
            )}
          </Popover>
        )}
        {onFullscreen && (
          <IconButton
            onCanvas={onCanvas}
            icon={fullscreen ? "minimize" : "maximize"}
            label={`${name}: ${fullscreen ? "exit lane fullscreen" : "lane fullscreen"}`}
            data-cursor-id={`lane-fullscreen:${lane.label}`}
            onClick={onFullscreen}
          />
        )}
      </div>
    </div>
  );
}
