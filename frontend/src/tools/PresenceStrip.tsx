import type { KeyboardEvent, MouseEvent } from "react";
import { categoryDot } from "./category";

/** How many frames Shift with an arrow key moves. */
const LEAP = 10;

/**
 * Where an object is across a video of `frames` frames: a groove with a mark for each inclusive `[first, last]` span,
 * in the color of `category`, a tick for each frame in `ticks` and a marker at the frame `current` on screen. With
 * `onSeek` it is a slider: a click asks for the frame under the pointer, clamped to the video, and the arrow keys
 * (with Shift, ten frames), Home and End move from `current`; without it the strip only shows.
 */
export function PresenceStrip({
  spans,
  frames,
  category,
  ticks = [],
  current,
  onSeek,
}: {
  spans: readonly (readonly [number, number])[];
  frames: number;
  category: string;
  ticks?: readonly number[];
  current?: number;
  onSeek?: (frame: number) => void;
}) {
  const count = Math.max(frames, 1);
  const at = (frame: number) => (Math.min(Math.max(frame, 0), count) / count) * 100;
  const last = count - 1;
  const now = Math.min(last, Math.max(0, current ?? 0));
  const seek = (frame: number) => onSeek?.(Math.min(last, Math.max(0, frame)));
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const by = event.shiftKey ? LEAP : 1;
    const moves: Partial<Record<string, number>> = {
      ArrowLeft: now - by,
      ArrowDown: now - by,
      ArrowRight: now + by,
      ArrowUp: now + by,
      Home: 0,
      End: last,
    };
    const to = moves[event.key];
    if (to === undefined) return;
    // The strip's keys move it, not the viewer's frame-step shortcuts.
    event.preventDefault();
    event.stopPropagation();
    seek(to);
  };
  const props = onSeek
    ? {
        role: "slider",
        tabIndex: 0,
        "aria-label": "Presence",
        "aria-valuemin": 0,
        "aria-valuemax": last,
        "aria-valuenow": now,
        "aria-valuetext": `Frame ${now} of ${last}`,
        onKeyDown,
        onClick: (event: MouseEvent<HTMLElement>) => {
          const box = event.currentTarget.getBoundingClientRect();
          if (box.width <= 0) return;
          seek(Math.floor(((event.clientX - box.left) / box.width) * count));
        },
      }
    : { "aria-hidden": true };
  return (
    <span
      {...props}
      className={`relative block h-icon overflow-hidden ${onSeek ? "cursor-pointer rounded-control focus-ring-inset" : ""}`}
    >
      <span className="absolute inset-x-0 inset-y-s rounded-control bg-hover" />
      {spans.map(([first, last]) => (
        <span
          key={first}
          className={`absolute inset-y-s min-w-hairline ${categoryDot(category)}`}
          style={{ left: `${at(first)}%`, width: `${at(last + 1) - at(first)}%` }}
        />
      ))}
      {ticks.map((frame) => (
        <span
          key={frame}
          data-tick={frame}
          className="absolute inset-y-0 w-hairline bg-muted"
          style={{ left: `min(${at(frame)}%, calc(100% - var(--spacing-hairline)))` }}
        />
      ))}
      {current !== undefined && (
        <span
          className="absolute inset-y-0 w-xs bg-accent"
          style={{ left: `min(${at(current)}%, calc(100% - var(--spacing-xs)))` }}
        />
      )}
    </span>
  );
}
