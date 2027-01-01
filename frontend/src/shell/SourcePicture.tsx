import type { ReactNode } from "react";
import { Icon } from "../kit/Icon";
import { pictureUrl } from "./rowPicture";
import type { SourceMenu } from "./SourceMenu";
import { tipOf, type TreeRow } from "./treeModel";
import { useStill } from "./useStill";

/** A recording in the reel. The control stays usable when a preview is unavailable or private. */
export function SourcePicture({
  row,
  session,
  onShow,
  menu,
  match,
}: {
  row: TreeRow;
  session: string | null;
  onShow: (side: boolean) => void;
  menu: SourceMenu;
  match?: ReactNode;
}) {
  const { info } = row;
  const url = pictureUrl(row, session);
  const { box, src } = useStill(url);
  const unavailable = info.status.status === "Unavailable";
  const waiting = info.status.status === "Pending";
  const label = info.label;
  const tip = tipOf(row, false);
  const placeholder = unavailable
    ? "Unavailable"
    : waiting
      ? "Resolving…"
      : src === null
        ? "No preview"
        : null;
  return (
    <div
      ref={box}
      data-cursor-id={`row:${info.key}`}
      className="group/picture relative mb-s flex min-w-0 flex-col"
      {...menu.events}
    >
      <button
        type="button"
        title={tip}
        aria-label={label}
        aria-disabled={waiting || undefined}
        className="relative flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-control text-left focus-ring"
        onClick={(event) => {
          if (!waiting) onShow(event.ctrlKey || event.metaKey);
        }}
      >
        <span className="relative flex aspect-video w-full flex-col items-center justify-center overflow-hidden rounded-control bg-video-field text-small text-on-canvas">
          {src ? (
            <img
              draggable={false}
              src={src}
              alt=""
              className="absolute inset-0 size-full object-contain"
            />
          ) : (
            <span className="flex w-full flex-col items-center gap-xs px-m text-video-muted">
              <Icon name={unavailable ? "triangle-alert" : "square-play"} />
              {placeholder && <span>{placeholder}</span>}
              {(placeholder || !url) && (
                <span className="w-full truncate text-center">{label}</span>
              )}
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
            <span className="absolute inset-x-0 bottom-0 flex flex-col bg-linear-to-t from-canvas-scrim to-transparent px-m pt-l pb-s group-hover/picture:bg-canvas-scrim group-focus-within/picture:bg-canvas-scrim">
              <span className="truncate font-medium">{label}</span>
              <span className="hidden truncate text-on-canvas-muted group-hover/picture:block group-focus-within/picture:block">
                {[row.facts, info.detail || info.location].filter(Boolean).join(" · ")}
              </span>
            </span>
          )}
        </span>
        {match}
      </button>
      <div className="absolute top-s right-s flex items-center rounded-control bg-canvas-scrim opacity-0 group-hover/picture:opacity-100 group-focus-within/picture:opacity-100 [@media(hover:none)]:opacity-100">
        {menu.trigger(label, true)}
      </div>
    </div>
  );
}
