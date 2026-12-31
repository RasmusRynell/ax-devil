import { useEffect, useRef, useState, type DragEvent, type ReactNode, type RefObject } from "react";
import { IconButton } from "../kit/IconButton";
import { HeaderDetailsContext, PaneActions } from "./actions";
import { PaneHeader } from "./PaneHeader";
import { dropLaneFocus } from "./laneFocus";
import { dropSide, type PaneKey, type Rect, type Side } from "./layout";

/** What a header drag carries: the encoded key of the pane. Nothing else is accepted by a pane. */
export const PANE_MIME = "application/x-ax-devil-pane";

const encodePane = (key: PaneKey) => (typeof key === "number" ? `v:${key}` : `p:${key}`);

function decodePane(raw: string): PaneKey | null {
  if (raw.startsWith("v:")) {
    const id = Number(raw.slice(2));
    return Number.isInteger(id) ? id : null;
  }
  return raw.startsWith("p:") ? raw.slice(2) : null;
}

const PIN = "Pin: keep this pane open when other content is opened";
const UNPIN = "Unpin: let opened content replace this pane";
const STATE = {
  pinned: "Pinned: opened content will not replace this pane",
  preview: "Preview (italic): opened content replaces this pane while it is active",
};

/** The half a hint fills, by the side a drop would take. */
const HALF: Record<Side, string> = {
  left: "inset-y-0 left-0 w-1/2",
  right: "inset-y-0 right-0 w-1/2",
  top: "inset-x-0 top-0 h-1/2",
  bottom: "inset-x-0 bottom-0 h-1/2",
};

/**
 * One pane of the split area: a header with the title, optional pin button and close button, over the content in
 * `children`. It sits at `rect` in the area. For a viewer pane, a press, click or focus anywhere inside makes it the active
 * pane, and only the active pane offers its viewer's commands to the shell. The header drags the pane (`dragged` holds
 * the key of the pane being dragged, which only this window's panes accept), and the pane takes drops of another pane:
 * while one is over it, the half it would land on is filled, and a drop calls `onDrop` with the dropped pane and side.
 */
export function Pane({
  paneKey,
  title,
  pinned = true,
  active = false,
  rect,
  canPin = false,
  canClose,
  dragged,
  onActivate,
  onPin,
  onClose,
  onDrop,
  onMenu,
  notice,
  children,
}: {
  paneKey: PaneKey;
  title: string;
  pinned?: boolean;
  active?: boolean;
  rect: Rect;
  canPin?: boolean;
  canClose: boolean;
  dragged: RefObject<PaneKey | null>;
  onActivate?: () => void;
  onPin?: (pin: boolean) => void;
  onClose: () => void;
  onDrop: (source: PaneKey, side: Side) => void;
  /** A right click on the header, at the pointer; the lanes below have menus of their own. */
  onMenu?: (x: number, y: number) => void;
  /** What to tell about the pane, above its viewer (a failed header action). */
  notice?: ReactNode;
  children: ReactNode;
}) {
  const [hint, setHint] = useState<Side | null>(null);
  // What the viewer in the pane says about its content, beside the title.
  const [details, setDetails] = useState("");
  const [navigation, setNavigation] = useState<HTMLDivElement | null>(null);
  const [overlays, setOverlays] = useState<HTMLDivElement | null>(null);
  // Enters minus leaves: a drag moving between this pane's children leaves and enters them without leaving the pane.
  const over = useRef(0);
  const onButton = useRef(false);
  const clear = () => {
    over.current = 0;
    setHint(null);
  };
  // A lane asked for the keyboard waits for a pane that is not ready; a pane that stops being active loses the request.
  useEffect(() => {
    if (typeof paneKey === "number" && !active) dropLaneFocus(paneKey);
  }, [active, paneKey]);
  // However the drag ends (a drop elsewhere, Escape), the hint goes.
  useEffect(() => {
    if (hint === null) return;
    window.addEventListener("dragend", clear);
    return () => window.removeEventListener("dragend", clear);
  }, [hint]);

  const sideOf = (event: DragEvent<HTMLElement>): Side => {
    const box = event.currentTarget.getBoundingClientRect();
    return dropSide(event.clientX - box.left, event.clientY - box.top, box.width, box.height);
  };
  const takes = (event: DragEvent<HTMLElement>) =>
    dragged.current !== null &&
    dragged.current !== paneKey &&
    event.dataTransfer.types.includes(PANE_MIME);

  // A keyboard or agent click can arrive without a pointer press or a focus change.
  const activate = () => {
    if (!active) onActivate?.();
  };
  const isViewer = typeof paneKey === "number";
  const headerTitle = onPin ? `${title}\n${pinned ? STATE.pinned : STATE.preview}` : title;

  return (
    <div
      role="group"
      aria-label={title}
      aria-current={active || undefined}
      data-cursor-id={`pane:${paneKey}`}
      data-popover-bounds=""
      data-cursor-pane={isViewer ? paneKey : undefined}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      className="absolute flex min-h-0 min-w-0 flex-col overflow-hidden bg-surface"
      onPointerDownCapture={(event) => {
        onButton.current = (event.target as Element).closest("button, input, select") !== null;
        activate();
      }}
      onFocusCapture={activate}
      onClickCapture={activate}
      onContextMenuCapture={activate}
      onDragEnter={(event) => {
        if (!takes(event)) return;
        over.current += 1;
        event.preventDefault();
      }}
      onDragOver={(event) => {
        if (!takes(event)) return clear();
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        const side = sideOf(event);
        setHint((now) => (now === side ? now : side));
      }}
      onDragLeave={() => {
        over.current -= 1;
        if (over.current <= 0) clear();
      }}
      onDrop={(event) => {
        const source = decodePane(event.dataTransfer.getData(PANE_MIME));
        const side = sideOf(event);
        clear();
        if (!takes(event) || source === null || source === paneKey) return;
        event.preventDefault();
        onDrop(source, side);
      }}
    >
      <div
        draggable
        title={headerTitle}
        onDragStart={(event) => {
          // A press on a header button is a click, not the start of a drag.
          if (onButton.current) return event.preventDefault();
          event.dataTransfer.setData(PANE_MIME, encodePane(paneKey));
          event.dataTransfer.effectAllowed = "move";
          dragged.current = paneKey;
        }}
        onDragEnd={() => {
          dragged.current = null;
        }}
        onContextMenu={(event) => {
          if (!onMenu) return;
          event.preventDefault();
          onMenu(event.clientX, event.clientY);
        }}
        className={`@container/header flex h-header shrink-0 items-center gap-xs border-b border-line px-xs text-aside ${
          active ? "bg-surface text-fg" : "bg-panel text-muted"
        }`}
      >
        <div ref={setNavigation} className="peer flex min-w-0 flex-1 items-center empty:hidden" />
        <span
          data-pane-title=""
          className={`hidden min-w-0 flex-1 truncate px-s peer-empty:block ${pinned ? "font-semibold" : "italic"}`}
        >
          {title}
        </span>
        {details && (
          <span
            data-header-details=""
            title={details}
            className="hidden max-w-field truncate px-s text-small text-muted tabular-nums @deck/header:block"
          >
            {details}
          </span>
        )}
        <div
          ref={setOverlays}
          className="flex min-w-0 shrink-0 items-center empty:hidden @tools/header:max-w-1/2"
        />
        {onPin && <span aria-hidden className="mx-xs h-icon shrink-0 border-l border-line" />}
        {onPin && (
          <IconButton
            icon={pinned ? "pin-filled" : "pin"}
            label={pinned ? UNPIN : PIN}
            aria-pressed={pinned}
            data-cursor-id={`pane-pin:${paneKey}`}
            disabled={!canPin}
            onClick={() => onPin(!pinned)}
          />
        )}
        <IconButton
          icon="x"
          label="Close this pane"
          data-cursor-id={`pane-close:${paneKey}`}
          disabled={!canClose}
          onClick={onClose}
        />
      </div>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {notice}
        {isViewer ? (
          <HeaderDetailsContext.Provider value={setDetails}>
            <PaneHeader value={{ navigation, overlays, title, pinned, width: rect.w }}>
              <PaneActions active={active}>{children}</PaneActions>
            </PaneHeader>
          </HeaderDetailsContext.Provider>
        ) : (
          children
        )}
      </div>
      {hint && (
        <div
          aria-hidden
          className={`pointer-events-none absolute z-10 border border-accent bg-accent/30 ${HALF[hint]}`}
        />
      )}
    </div>
  );
}
