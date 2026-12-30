import type { ReactNode } from "react";
import { Icon } from "../kit/Icon";
import { IconButton } from "../kit/IconButton";
import { pictureUrl } from "./rowPicture";
import { tipOf, type TreeRow } from "./treeModel";
import { useStill } from "./useStill";

/** A tile and a group heading both open the existing row menu at the trigger or the pointer. */
export type ShowMenu = (key: string, x: number, y: number, from: HTMLElement) => void;

/** Keyboard and pointer access to the same menu as a right click. */
export function RowMenuButton({
  row,
  onMenu,
  onCanvas = false,
}: {
  row: TreeRow;
  onMenu: ShowMenu;
  onCanvas?: boolean;
}) {
  return (
    <IconButton
      icon="ellipsis"
      label={`Actions for ${row.info.label}`}
      aria-haspopup="menu"
      onCanvas={onCanvas}
      className="rounded-control"
      onClick={({ currentTarget }) => {
        const { left, bottom } = currentTarget.getBoundingClientRect();
        onMenu(row.info.key, left, bottom, currentTarget);
      }}
    />
  );
}

/** A recording or an open pane. The control stays usable when a preview is unavailable or private. */
export function SourcePicture({
  row,
  session,
  onShow,
  onMenu,
  pane,
  match,
}: {
  row: TreeRow;
  session: string | null;
  onShow: (side: boolean) => void;
  onMenu: ShowMenu;
  pane?: { id: number; active: boolean; pinned: boolean; mixed: boolean; onClose?: () => void };
  match?: ReactNode;
}) {
  const { info } = row;
  // Open streams have no still while connecting. Fetch once the viewer has a frame, and again after recovery.
  const live = row.itemKind === "live";
  const ready =
    !live || row.stream === "live" || row.stream === "paused" || row.stream === "stalled";
  const url = ready ? pictureUrl(row, session) : undefined;
  const { box, src } = useStill(url, live);
  const unavailable = info.status.status === "Unavailable";
  const waiting = info.status.status === "Pending";
  const label = info.label;
  const name = pane ? `Focus ${label}` : label;
  const tip = tipOf(row, Boolean(pane));
  const placeholder = unavailable
    ? "Unavailable"
    : waiting
      ? "Resolving…"
      : src === null
        ? "No preview"
        : null;
  const menu = (target: HTMLElement, x: number, y: number) => onMenu(info.key, x, y, target);
  return (
    <div
      ref={box}
      data-cursor-id={pane ? `open:${pane.id}` : `row:${info.key}`}
      className="group/picture relative mb-s flex min-w-0 flex-col"
      onContextMenu={(event) => {
        event.preventDefault();
        menu(
          event.currentTarget.querySelector("button") ?? event.currentTarget,
          event.clientX,
          event.clientY,
        );
      }}
    >
      <button
        type="button"
        title={tip}
        aria-label={name}
        aria-current={pane?.active}
        aria-disabled={waiting || undefined}
        className={`relative flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-control text-left focus-ring ${pane?.active ? "after:pointer-events-none after:absolute after:inset-0 after:rounded-control after:border-edge after:border-accent" : ""}`}
        onClick={(event) => {
          if (!waiting) onShow(event.ctrlKey || event.metaKey);
        }}
        onKeyDown={(event) => {
          if (event.key === "F10" && event.shiftKey) {
            event.preventDefault();
            const { left, bottom } = event.currentTarget.getBoundingClientRect();
            menu(event.currentTarget, left, bottom);
          }
        }}
      >
        <span className="relative flex aspect-video w-full flex-col items-center justify-center overflow-hidden rounded-control bg-canvas text-small text-on-canvas">
          {src ? (
            <img
              draggable={false}
              src={src}
              alt=""
              className="absolute inset-0 size-full object-contain"
            />
          ) : (
            <span className="flex w-full flex-col items-center gap-xs px-m text-on-canvas-muted">
              <Icon name={unavailable ? "triangle-alert" : live ? "video" : "square-play"} />
              {placeholder && <span>{placeholder}</span>}
              {(placeholder || !url) && (
                <span className="w-full truncate text-center">{label}</span>
              )}
            </span>
          )}
          {pane && (pane.pinned || pane.mixed) && (
            <span className="absolute top-s left-s flex items-center gap-xs rounded-control bg-canvas-scrim px-s py-xs">
              {pane.pinned && (
                <span role="img" aria-label="Pinned">
                  <Icon name="pin-filled" />
                </span>
              )}
              {pane.mixed && (live ? "Live" : "Offline")}
            </span>
          )}
          {info.warnings.length > 0 && (
            <span
              title={tip}
              className="absolute bottom-s left-s rounded-control bg-canvas-scrim p-xs"
            >
              <Icon name="triangle-alert" />
            </span>
          )}
          {!match && !placeholder && url && (
            <span className="absolute inset-x-0 bottom-0 hidden flex-col bg-canvas-scrim px-m py-s group-hover/picture:flex group-focus-within/picture:flex">
              <span className="truncate font-medium">{label}</span>
              <span className="truncate text-on-canvas-muted">
                {[row.facts, info.detail || info.location].filter(Boolean).join(" · ")}
              </span>
            </span>
          )}
        </span>
        {match}
      </button>
      <div className="absolute top-s right-s flex items-center rounded-control bg-canvas-scrim opacity-0 group-hover/picture:opacity-100 group-focus-within/picture:opacity-100 [@media(hover:none)]:opacity-100">
        <RowMenuButton row={row} onMenu={onMenu} onCanvas />
        {pane?.onClose && (
          <IconButton onCanvas icon="x" label={`Close ${label}`} onClick={pane.onClose} />
        )}
      </div>
    </div>
  );
}
