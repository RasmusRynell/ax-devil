/** Where the lanes of a picture go: the grid they tile. Shared by the viewer and the export page. */

import type { Hidden } from "../viewer/hidden";
import type { LaneState } from "../lanes/lanes";
import type { LaneCell } from "./renderer";

/** The indices of the lanes the user has not hidden. */
export function shownLanes(lanes: readonly LaneState[], hidden: Hidden, entry: string): number[] {
  return lanes.flatMap((lane, index) => (hidden.lane(entry, lane.label) ? [] : [index]));
}

/** Whether the entry has lanes and the user hid every one: there is nothing to play. */
export function allHidden(lanes: readonly LaneState[], shown: readonly number[]): boolean {
  return lanes.length > 0 && shown.length === 0;
}

/** The lane whose cell holds the point, or null. */
export function laneAt(cells: readonly LaneCell[], x: number, y: number): number | null {
  const found = cells.find(
    ({ rect }) => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height,
  );
  return found ? found.lane : null;
}

/** How many columns `count` lanes sit in: one row of one or two, else the smallest square that holds them. */
export function columnsFor(count: number): number {
  return count <= 2 ? count : Math.ceil(Math.sqrt(count));
}

/**
 * Picks the column count that maximizes the rendered picture area for `count` lanes of aspect ratio `aspect`
 * inside a `width` × `height` box with `gap` gutters (and optional `header` strip reserved per cell).
 * Prefers a zero-waste grid (no empty trailing cells) when its picture area is within 15% of the best padded grid.
 */
export function columnsForFit(
  count: number,
  width: number,
  height: number,
  gap: number,
  aspect: number,
  header = 0,
): number {
  if (count <= 1) return count;
  if (width <= 0 || height <= 0 || aspect <= 0) return columnsFor(count);
  let bestCols = columnsFor(count);
  let bestArea = -1;
  let bestWaste = Infinity;
  let fullCols = -1;
  let fullArea = -1;
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const cellW = Math.max(0, (width - gap * (cols - 1)) / cols);
    const cellH = Math.max(0, (height - gap * (rows - 1)) / rows - header);
    const scale = Math.min(cellW / aspect, cellH);
    const area = scale > 0 ? scale * scale * aspect : 0;
    const waste = cols * rows - count;
    if (area > bestArea + 0.5 || (Math.abs(area - bestArea) <= 0.5 && waste < bestWaste)) {
      bestArea = area;
      bestWaste = waste;
      bestCols = cols;
    }
    if (waste === 0 && area > fullArea + 0.5) {
      fullArea = area;
      fullCols = cols;
    }
  }
  if (bestWaste > 0 && fullCols > 0 && fullArea >= bestArea * 0.85) return fullCols;
  return bestCols;
}

/** The gutter between lanes in CSS pixels (`--spacing-xs`; spacing is fixed pixels), as the reference's lane grid had. */
export const LANE_GAP = 2;

/**
 * Where each of `lanes` (lane indices) goes in a grid filling `width` by `height` CSS pixels, left to right and top to
 * bottom, `gap` pixels apart. When `aspect` (picture width / height) is given, chooses the column count that maximizes
 * the fitted picture area; otherwise falls back to `columnsFor`. Edges are whole pixels; the gaps are exactly `gap`
 * wide, or the cells shrink to nothing.
 */
export function layoutLanes(
  lanes: readonly number[],
  width: number,
  height: number,
  gap: number,
  aspect?: number,
  header = 0,
): LaneCell[] {
  const columns =
    aspect && aspect > 0
      ? columnsForFit(lanes.length, width, height, gap, aspect, header)
      : columnsFor(lanes.length);
  if (columns === 0) return [];
  const rows = Math.ceil(lanes.length / columns);
  const pitch = { x: (width + gap) / columns, y: (height + gap) / rows };
  return lanes.map((lane, at) => {
    const row = Math.floor(at / columns);
    const column = at - row * columns;
    const x = Math.round(column * pitch.x);
    const y = Math.round(row * pitch.y);
    return {
      lane,
      rect: {
        x,
        y,
        width: Math.max(0, Math.round((column + 1) * pitch.x - gap) - x),
        height: Math.max(0, Math.round((row + 1) * pitch.y - gap) - y),
      },
    };
  });
}
