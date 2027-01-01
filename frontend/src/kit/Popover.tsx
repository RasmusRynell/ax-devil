import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useOutsidePress } from "./useOutsidePress";

const FIRST_CONTROL =
  'input:not(:disabled), select:not(:disabled), button:not(:disabled), [role^="menuitem"]:not(:disabled)';

interface Props {
  /** The trigger's accessible name and tooltip, and the panel's name. */
  label: string;
  /** What the trigger shows: an icon, say, or a name. */
  trigger: ReactNode;
  /** The panel's content, or a function of the way to close it. */
  children: ReactNode | ((close: () => void) => ReactNode);
  /** White on the near-black video scrim, instead of the theme's text color. */
  onCanvas?: boolean;
  /** Sizes the trigger. */
  className?: string;
}

/** Keeps `[start, start + size]` inside `[from, to]`, preferring the start. */
function within(start: number, size: number, from: number, to: number): number {
  return Math.max(from, Math.min(start, to - size));
}

// How far a panel keeps from the top and bottom of its area when it can (the `spacing-m` token), so it does not sit
// flush on a bar along that edge.
const CLEARANCE = 8;

/** Where between `top` and `bottom` a panel `natural` tall opens for a button at `at`, and the most it may grow to. */
function vertical(at: DOMRect, natural: number, top: number, bottom: number) {
  const height = Math.min(natural, bottom - top);
  // Below the button; above it when it does not fit below and there is more room above.
  const above = height > bottom - at.bottom && at.top - top > bottom - at.bottom;
  const y = within(above ? at.top - height : at.bottom, height, top, bottom);
  return { y, maxHeight: (above ? at.top : bottom) - y, covers: !above && y < at.bottom };
}

/**
 * Where a panel opens for its button: below it when it fits, else above it when there is more room there, kept inside
 * the nearest ancestor marked with `data-popover-bounds` (the window without one), and no larger than that area, so it
 * scrolls instead of leaving it. It keeps clear of the area's top and bottom edges when it fits with room to spare,
 * unless only that would make it cover its button. Its height is its content's, not the height it was last capped
 * to, so a placement made again for the same content comes out the same.
 */
function placement(button: HTMLElement, panel: HTMLElement): CSSProperties {
  const at = button.getBoundingClientRect();
  const area = button.closest("[data-popover-bounds]")?.getBoundingClientRect();
  const { left, top, right, bottom } = area ?? {
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  };
  const width = Math.min(panel.offsetWidth, right - left);
  const natural = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
  const flush = vertical(at, natural, top, bottom);
  const clear =
    natural + 2 * CLEARANCE <= bottom - top
      ? vertical(at, natural, top + CLEARANCE, bottom - CLEARANCE)
      : flush;
  const { y, maxHeight } = clear.covers && !flush.covers ? flush : clear;
  const x = within(at.left, width, left, right);
  return {
    left: x,
    top: y,
    // Only the room to the right of the panel's left edge, so a panel that grows after it was placed (a scrollbar
    // joins it once its height is capped) narrows instead of leaving the area.
    maxWidth: `min(var(--spacing-popover-limit), ${right - x}px)`,
    maxHeight,
  };
}

/**
 * A button that opens a panel of controls beside it. Opening moves focus into the panel; Escape, a click elsewhere
 * or Tab out of it closes it (the click that closes it is not passed on), and Escape returns focus to the button. The panel keeps plain keys to itself, so
 * Space on one of its controls never reaches the viewer's shortcuts.
 */
export function Popover({ label, trigger, children, onCanvas = false, className = "" }: Props) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const close = () => setOpen(false);

  // The panel is placed when it opens and again whenever its content, the window or the area it stays in changes size:
  // a placement made for a layout that has since changed would leave the window.
  useLayoutEffect(() => {
    if (!open) return setPlace(undefined);
    const [trigger, box] = [button.current, panel.current];
    if (!trigger || !box) return;
    const update = () => setPlace(placement(trigger, box));
    update();
    window.addEventListener("resize", update);
    const area = trigger.closest("[data-popover-bounds]");
    const watch = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    watch?.observe(box);
    if (area) watch?.observe(area);
    return () => {
      window.removeEventListener("resize", update);
      watch?.disconnect();
    };
  }, [open]);

  useOutsidePress(() => root.current, close, open);

  useEffect(() => {
    if (!open) return;
    const selectedTab = panel.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]:not(:disabled)',
    );
    (selectedTab ?? panel.current?.querySelector<HTMLElement>(FIRST_CONTROL))?.focus();
  }, [open]);

  const onKey = (event: KeyboardEvent) => {
    if (!open || event.ctrlKey || event.altKey || event.metaKey) return;
    event.stopPropagation();
    if (event.key !== "Escape") return;
    event.preventDefault();
    setOpen(false);
    button.current?.focus();
  };

  const tone = onCanvas ? "text-on-canvas hover:bg-canvas-hover" : "text-fg hover:bg-hover";
  return (
    <div
      ref={root}
      onKeyDown={onKey}
      onKeyUp={(event) => {
        if (open) event.stopPropagation();
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !root.current?.contains(event.relatedTarget)) setOpen(false);
      }}
      className="relative min-w-0"
    >
      <button
        ref={button}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
        className={`flex h-row max-w-full items-center gap-s rounded-control bg-transparent focus-ring-inset ${tone} ${className}`}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panel}
          id={panelId}
          role="dialog"
          aria-label={label}
          tabIndex={-1}
          style={place}
          className="fixed z-10 max-h-screen w-max max-w-popover-limit overflow-y-auto rounded-popup border border-line-strong bg-popup p-m text-fg shadow-popup outline-none"
        >
          {typeof children === "function" ? children(close) : children}
        </div>
      )}
    </div>
  );
}
