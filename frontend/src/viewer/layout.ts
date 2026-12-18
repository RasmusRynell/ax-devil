import type { Axis, Layout } from "../generated/api";

/** Identifies a leaf pane: a viewer id (`number`) or a plugin main mount id (`string`). */
export type PaneKey = number | string;

/** Where a dragged pane lands on another: it takes that half of it. */
export type Side = "left" | "right" | "top" | "bottom";

/** A box in CSS pixels, from the top left corner of the area. */
export type Rect = { x: number; y: number; w: number; h: number };

/** The size of the area the panes fill, in CSS pixels. */
export type Size = { w: number; h: number };

/** Which child to take at each split on the way down from the root: 0 the first, 1 the second. */
export type Path = readonly (0 | 1)[];

/** A split seen from outside: where its seam is and how far the seam may move. */
export interface SeamInfo {
  path: Path;
  /** The split's axis: a row split has a vertical seam. */
  axis: Axis;
  /** The space the split divides. */
  rect: Rect;
  /** The seam's distance from the start of `rect`, along the axis. */
  offset: number;
  /** The nearest and farthest `offset` the panes' least sizes allow. */
  least: number;
  most: number;
}

/**
 * [AI] The least a pane shrinks to, in CSS pixels: wide enough for its header buttons and a title stub, and tall
 * enough for the header and a strip of picture. Two panes fit the 320 CSS pixels of the smallest window at 200% zoom;
 * more are reached by scrolling the area. The Python panes keep their widgets' own minimum sizes instead of one number.
 */
export const LEAST_PANE: Size = { w: 160, h: 120 };

/** The whole of a split, in shares. */
export const WHOLE = 10_000;

/** What a new split gives the first child: an equal part. */
export const HALF = WHOLE / 2;

/** [AI] The size areas are compared at when no pane has been measured, such as choosing where an opened item goes. */
const NOMINAL: Size = { w: 1600, h: 900 };

const leafKey = (layout: Layout): PaneKey | undefined =>
  layout.type === "pane" ? layout.viewer : layout.type === "plugin" ? layout.view : undefined;

const leafNode = (key: PaneKey): Layout =>
  typeof key === "number" ? { type: "pane", viewer: key } : { type: "plugin", view: key };

/** The viewers in the panes, in layout order. */
export function leaves(layout: Layout | undefined): number[] {
  if (!layout) return [];
  if (layout.type === "pane") return [layout.viewer];
  if (layout.type === "plugin") return [];
  return [...leaves(layout.first), ...leaves(layout.second)];
}

/** The plugin main mounts in the panes, in layout order. */
export function pluginLeaves(layout: Layout | undefined): string[] {
  if (!layout) return [];
  if (layout.type === "plugin") return [layout.view];
  if (layout.type === "pane") return [];
  return [...pluginLeaves(layout.first), ...pluginLeaves(layout.second)];
}

/** Every leaf pane (viewers and plugin mounts), in layout order. */
export function allLeaves(layout: Layout | undefined): PaneKey[] {
  if (!layout) return [];
  if (layout.type === "split") return [...allLeaves(layout.first), ...allLeaves(layout.second)];
  return [layout.type === "pane" ? layout.viewer : layout.view];
}

/**
 * `layout` without the panes `keep` rejects. A split that loses one child becomes the other, which keeps its own
 * shares, so what surrounds a closed pane does not move; `undefined` when no pane is left.
 */
export function prune(
  layout: Layout | undefined,
  keep: (key: PaneKey) => boolean,
): Layout | undefined {
  if (!layout) return undefined;
  if (layout.type !== "split") {
    return keep(layout.type === "pane" ? layout.viewer : layout.view) ? layout : undefined;
  }
  const first = prune(layout.first, keep);
  const second = prune(layout.second, keep);
  if (first === layout.first && second === layout.second) return layout;
  return first && second ? { ...layout, first, second } : (first ?? second);
}

/** `layout` without the pane `key`. */
export const remove = (layout: Layout | undefined, key: PaneKey): Layout | undefined =>
  prune(layout, (id) => id !== key);

/** `layout` with the pane `from` showing `to` instead. */
export function swap(layout: Layout, from: PaneKey, to: PaneKey): Layout {
  if (layout.type !== "split") {
    return (layout.type === "pane" ? layout.viewer : layout.view) === from ? leafNode(to) : layout;
  }
  return { ...layout, first: swap(layout.first, from, to), second: swap(layout.second, from, to) };
}

/**
 * `layout` with a pane for `added` taking the `side` half of the pane `target`. Left and right make a row, top and
 * bottom a column; the two start equal. Without `target` in the layout, it is unchanged.
 */
export function split(layout: Layout, target: PaneKey, added: PaneKey, side: Side): Layout {
  if (layout.type === "split")
    return {
      ...layout,
      first: split(layout.first, target, added, side),
      second: split(layout.second, target, added, side),
    };
  if (leafKey(layout) !== target) return layout;
  const node = leafNode(added);
  const first = side === "left" || side === "top";
  return {
    type: "split",
    axis: side === "left" || side === "right" ? "row" : "column",
    share: HALF,
    first: first ? node : layout,
    second: first ? layout : node,
  };
}

/**
 * `layout` with the pane `key` moved onto the `side` half of the pane `target`. The pane it leaves collapses
 * into its sibling. Dropping a pane on itself, or on a pane the layout does not have, changes nothing.
 */
export function move(layout: Layout, key: PaneKey, target: PaneKey, side: Side): Layout {
  const rest = remove(layout, key);
  if (
    key === target ||
    !rest ||
    !allLeaves(layout).includes(key) ||
    !allLeaves(rest).includes(target)
  )
    return layout;
  return split(rest, target, key, side);
}

/** `layout` with the split at `path` giving its first child `share`, kept inside 1 to 9999. */
export function resize(layout: Layout, path: Path, share: number): Layout {
  if (layout.type !== "split") return layout;
  const [head, ...rest] = path;
  if (head === undefined)
    return { ...layout, share: Math.max(1, Math.min(WHOLE - 1, Math.round(share))) };
  return head === 0
    ? { ...layout, first: resize(layout.first, rest, share) }
    : { ...layout, second: resize(layout.second, rest, share) };
}

/** The least `layout` takes along `axis`: panes in a row add their widths, and a column is as wide as its widest. */
function leastAlong(layout: Layout, axis: Axis): number {
  if (layout.type !== "split") return axis === "row" ? LEAST_PANE.w : LEAST_PANE.h;
  const [a, b] = [leastAlong(layout.first, axis), leastAlong(layout.second, axis)];
  return layout.axis === axis ? a + b : Math.max(a, b);
}

/**
 * Where a split puts its seam inside `length`, which holds both children's least sizes (`extent` makes sure of it): its
 * share, kept so neither child gets less than its least.
 */
function seamAt(layout: Layout & { type: "split" }, length: number) {
  const [a, b] = [leastAlong(layout.first, layout.axis), leastAlong(layout.second, layout.axis)];
  const wanted = Math.round((length * layout.share) / WHOLE);
  return { offset: Math.max(a, Math.min(length - b, wanted)), least: a, most: length - b };
}

/**
 * The size the panes take in an area of `size`: the area, or larger when the panes' least sizes need more room, which
 * the area then scrolls instead of squeezing the panes out of reach.
 */
export function extent(layout: Layout | undefined, size: Size): Size {
  if (!layout) return size;
  return {
    w: Math.max(size.w, leastAlong(layout, "row")),
    h: Math.max(size.h, leastAlong(layout, "column")),
  };
}

function lay(
  layout: Layout,
  rect: Rect,
  path: Path,
  into: { rects: Map<PaneKey, Rect>; seams: SeamInfo[] },
): void {
  if (layout.type !== "split") {
    into.rects.set(layout.type === "pane" ? layout.viewer : layout.view, rect);
    return;
  }
  const row = layout.axis === "row";
  const { offset, least, most } = seamAt(layout, row ? rect.w : rect.h);
  into.seams.push({ path, axis: layout.axis, rect, offset, least, most });
  const [first, second] = row
    ? [
        { ...rect, w: offset },
        { ...rect, x: rect.x + offset, w: rect.w - offset },
      ]
    : [
        { ...rect, h: offset },
        { ...rect, y: rect.y + offset, h: rect.h - offset },
      ];
  lay(layout.first, first, [...path, 0], into);
  lay(layout.second, second, [...path, 1], into);
}

function laid(layout: Layout | undefined, size: Size) {
  const into = { rects: new Map<PaneKey, Rect>(), seams: [] as SeamInfo[] };
  if (layout) lay(layout, { x: 0, y: 0, ...extent(layout, size) }, [], into);
  return into;
}

/** The box of each pane in an area of `size`, with the least sizes applied. */
export const rects = (layout: Layout | undefined, size: Size): Map<PaneKey, Rect> =>
  laid(layout, size).rects;

/** The seam of each split in an area of `size`. */
export const seams = (layout: Layout | undefined, size: Size): SeamInfo[] =>
  laid(layout, size).seams;

/** The share that puts the seam of `seam` at `offset`. */
export const shareAt = (seam: SeamInfo, offset: number): number =>
  (WHOLE * offset) / (seam.axis === "row" ? seam.rect.w : seam.rect.h);

/** The pane with the greatest area, the first in layout order among equals. */
export function largest(layout: Layout | undefined, size: Size = NOMINAL): PaneKey | undefined {
  let found: PaneKey | undefined;
  let best = -1;
  for (const [key, { w, h }] of rects(layout, size)) {
    if (w * h > best) [found, best] = [key, w * h];
  }
  return found;
}

/**
 * The half of a pane a drop at (`x`, `y`) in a pane of `w` by `h` lands on. The bands along the top and the bottom,
 * the larger of 24 pixels and a quarter of the height, come first; between them, the left half or the right.
 */
export function dropSide(x: number, y: number, w: number, h: number): Side {
  const band = Math.max(24, Math.floor(h * 0.25));
  if (y < band) return "top";
  if (y > h - band) return "bottom";
  return x < Math.floor(w / 2) ? "left" : "right";
}
