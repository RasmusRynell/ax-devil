import type { ReactNode } from "react";
import { Icon } from "../kit/Icon";
import { Popover } from "../kit/Popover";
import { CHECK, QUIET } from "../kit/look";
import { laneSignals } from "../lanes/LaneChip";
import type { LaneState } from "../lanes/lanes";
import { HeaderSlot } from "../viewer/PaneHeader";

/** A picture can still need attention while another picture owns the shared controls. */
export function PictureName({
  lane,
  name,
  active,
  showName,
  difference,
  onChoose,
  onCanvas,
}: {
  lane: LaneState;
  name: string;
  active: boolean;
  showName: boolean;
  difference?: boolean;
  onChoose: () => void;
  onCanvas: boolean;
}) {
  const { filters, notices, busy, parsing } = laneSignals(lane);
  const loading = busy || parsing;
  const signal = !active && (loading || filters > 0 || notices.length > 0 || difference);
  if (!showName && !signal) return null;
  const status = [
    loading && "Loading…",
    notices.length && `${notices.length} errors`,
    filters && `Filtered (${filters} changed)`,
    difference && "Differences only",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <button
      type="button"
      title={[name, status].filter(Boolean).join(" · ")}
      aria-label={`Select ${name}`}
      aria-description={status || undefined}
      aria-pressed={active}
      className={`pointer-events-auto inline-flex h-row min-w-0 max-w-full items-center gap-s rounded-control px-s text-aside focus-ring-inset ${
        onCanvas
          ? "bg-canvas-chip text-on-canvas hover:bg-canvas"
          : "text-muted hover:bg-hover aria-pressed:bg-accent/15 aria-pressed:text-accent"
      }`}
      onClick={onChoose}
    >
      {showName && (
        <span className="truncate text-left" dir="rtl">
          <bdi>{name}</bdi>
        </span>
      )}
      {signal && (
        <>
          {loading && (
            <span role="status" className="truncate">
              Loading…
            </span>
          )}
          {notices.length > 0 && (
            <span className={onCanvas ? "text-on-canvas-danger" : "text-danger"}>
              <Icon name="triangle-alert" />
            </span>
          )}
          {filters > 0 && <Icon name="funnel" />}
          {difference && (
            <span role="img" aria-label={`${name}: differences only`} className="text-small">
              Diff
            </span>
          )}
        </>
      )}
    </button>
  );
}

/** One picker for the visible pictures and the overlays that can be restored. Selection never changes visibility. */
export function OverlayHeader({
  lanes,
  shown,
  selected,
  caption,
  names,
  grouped,
  space,
  local,
  fullscreen,
  onHide,
  onShow,
  onChoose,
  onContextLane,
  difference,
  picture,
  children,
}: {
  lanes: readonly LaneState[];
  shown: readonly number[];
  selected: number | null;
  caption: (index: number) => string;
  names: boolean;
  grouped: boolean;
  /** Available width in rows, so the controls respond to text size too. */
  space: number;
  local: boolean;
  fullscreen: boolean;
  onHide?: (label: string) => void;
  onShow?: (label: string) => void;
  onChoose: (index: number) => void;
  onContextLane?: (index: number) => void;
  difference?: boolean;
  picture: (index: number) => ReactNode;
  children: ReactNode;
}) {
  const active = selected === null ? null : lanes[selected];
  const choose =
    !fullscreen &&
    (lanes.length > 1 || (lanes.length === 1 && lanes[0].source !== null && (onShow || onHide)));
  const label =
    selected === null ? "Show overlays" : names && shown.length === 1 ? caption(selected) : "";
  const signals = active && laneSignals(active);
  const warning = signals && signals.notices.length > 0;
  const filtered = signals && signals.filters > 0;
  const busy = signals && (signals.busy || signals.parsing);
  const compact =
    !local &&
    ((space < 10 && active?.source != null) ||
      (space < 18 && (warning || filtered || busy || difference)));
  const onCanvas = local && !compact;
  return (
    <HeaderSlot slot="overlays" local={local}>
      <div
        data-lane-header={selected}
        className={`flex min-w-0 items-center gap-xs ${local ? "absolute top-xs right-xs max-w-full rounded-control bg-canvas-chip text-on-canvas" : ""}`}
        onPointerDown={(event) => event.stopPropagation()}
        onPointerMove={(event) => event.stopPropagation()}
        onContextMenu={() => selected !== null && onContextLane?.(selected)}
      >
        {choose ? (
          <div className={grouped ? "shrink-0" : "min-w-0"}>
            <Popover
              label={selected === null ? "Show overlays" : "Choose overlays"}
              onCanvas={onCanvas}
              className="justify-center px-s"
              trigger={
                <>
                  <Icon name="layers" />
                  {space >= 12 && label && <bdi className="max-w-nav truncate">{label}</bdi>}
                  {!grouped && shown.length > 1 && space >= 10 && <span>{shown.length}</span>}
                  {space >= 12 && <Icon name="chevron-down" />}
                </>
              }
            >
              {(close) => (
                <div className="flex max-w-popover flex-col gap-xs">
                  {lanes.map((lane, index) => {
                    const visible = shown.includes(index);
                    const change = visible ? onHide : onShow;
                    return (
                      <div key={lane.label} className="flex items-center gap-s">
                        {(onShow || onHide) && (
                          <label className="flex size-row shrink-0 items-center justify-center">
                            <input
                              type="checkbox"
                              className={CHECK}
                              aria-label={`Show ${caption(index)}`}
                              checked={visible}
                              disabled={!change}
                              onChange={() => change?.(lane.label)}
                            />
                          </label>
                        )}
                        <button
                          type="button"
                          disabled={!visible}
                          aria-pressed={selected === index}
                          className={`${QUIET} min-w-0 flex-1 justify-start text-left aria-pressed:bg-accent/15 aria-pressed:text-accent`}
                          onClick={() => {
                            onChoose(index);
                            close();
                          }}
                        >
                          <bdi className="wrap-anywhere">{caption(index)}</bdi>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Popover>
          </div>
        ) : (
          label &&
          active &&
          space >= 12 && (
            <bdi className="max-w-nav truncate px-s" title={label}>
              {label}
            </bdi>
          )
        )}
        {grouped && <div className="flex min-w-0 items-center gap-xs">{shown.map(picture)}</div>}
        {selected !== null && compact ? (
          <Popover
            label={`${caption(selected)}: more controls`}
            className="size-row justify-center"
            trigger={
              warning ? (
                <span className="text-danger">
                  <Icon name="triangle-alert" />
                </span>
              ) : filtered ? (
                <Icon name="funnel" />
              ) : difference ? (
                "Diff"
              ) : busy ? (
                <span role="status">…</span>
              ) : (
                <Icon name="ellipsis" />
              )
            }
          >
            {children}
          </Popover>
        ) : (
          children
        )}
      </div>
    </HeaderSlot>
  );
}
