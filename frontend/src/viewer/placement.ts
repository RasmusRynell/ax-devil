import type { Layout, View, ViewerView } from "../generated/api";
import { MAX_PANES } from "../session/views";
import {
  allLeaves,
  largest,
  leaves,
  move,
  pluginLeaves,
  prune,
  remove,
  resize,
  split,
  swap,
  type PaneKey,
  type Path,
  type Side,
} from "./layout";

/** The viewer in front, if it is one the layout places. */
const frontPane = (view: View): number | undefined =>
  view.active !== undefined && leaves(view.layout).includes(view.active) ? view.active : undefined;

/** Where a new viewer goes: in place of a pane, or to the right of one, or (without a layout) alone. */
type Spot = { replacing: number } | { beside: PaneKey } | undefined;

/**
 * `view` with a new viewer at `spot`, in front. A viewer is numbered one above the highest the window has had,
 * so a replaced one is never reused. The layout places the viewers; the view keeps no other. Absent when the viewer
 * would be a ninth pane.
 */
function put(view: View, spot: Spot, shown: ViewerView): View | undefined {
  const id = Math.max(0, ...Object.keys(view.viewers).map(Number)) + 1;
  let layout: Layout;
  if (!view.layout || !spot) layout = { type: "pane", viewer: id };
  else if ("replacing" in spot) layout = swap(view.layout, spot.replacing, id);
  else if (allLeaves(view.layout).length >= MAX_PANES) return undefined;
  else layout = split(view.layout, spot.beside, id, "right");
  const placed = leaves(layout);
  const viewers: View["viewers"] = {};
  for (const viewer of placed) viewers[viewer] = viewer === id ? shown : view.viewers[viewer];
  return { ...view, active: id, layout, viewers };
}

const viewerOf = (item: string, entry: string | undefined, pinned: boolean): ViewerView => ({
  item,
  pinned,
  ...(entry && { entry }),
});

/**
 * Places newly added content by the same preview rule as ordinary Open. Without a front pane, split the largest.
 */
export function autoPlace(view: View, item: string, entry?: string): View | undefined {
  return open(view, item, entry);
}

/** Ordinary Open creates a fresh preview, replacing the front preview or splitting beside a pinned pane. */
export function open(view: View, item: string, entry?: string): View | undefined {
  const front = frontPane(view);
  const target = front ?? largest(view.layout);
  const spot =
    target === undefined
      ? undefined
      : front !== undefined && !view.viewers[front]?.pinned
        ? { replacing: front }
        : { beside: target };
  return put(view, spot, viewerOf(item, entry, false));
}

/** Open to the Side: a pinned viewer to the right of the front pane, whatever that pane is. */
export function openToSide(view: View, item: string, entry?: string): View | undefined {
  const front = frontPane(view) ?? largest(view.layout);
  return put(
    view,
    front === undefined ? undefined : { beside: front },
    viewerOf(item, entry, true),
  );
}

/**
 * Brings forward a viewer already showing `item` (and `entry`, when given), the front one if it is such: `view` with
 * that viewer in front, or `undefined` when there is none.
 */
export function reuse(view: View, item: string, entry?: string): View | undefined {
  const showing = leaves(view.layout).filter((id) => {
    const viewer = view.viewers[id];
    return viewer?.item === item && (entry === undefined || viewer.entry === entry);
  });
  const found =
    view.active !== undefined && showing.includes(view.active) ? view.active : showing[0];
  if (found === undefined) return undefined;
  return found === view.active ? view : { ...view, active: found };
}

/**
 * `view` with a plugin's main mount placed beside the active (or largest) pane, or alone when the layout is empty.
 * Already open is a no-op; absent when adding it would exceed the pane cap.
 */
export function openPlugin(view: View, plugin: string): View | undefined {
  if (pluginLeaves(view.layout).includes(plugin)) return view;
  if (!view.layout) return { ...view, layout: { type: "plugin", view: plugin } };
  if (allLeaves(view.layout).length >= MAX_PANES) return undefined;
  const target = frontPane(view) ?? largest(view.layout);
  const layout: Layout =
    target === undefined
      ? { type: "plugin", view: plugin }
      : split(view.layout, target, plugin, "right");
  return { ...view, layout };
}

/** `view` without the plugin main mount `plugin`. Surrounding panes keep their shares. */
export function closePlugin(view: View, plugin: string): View {
  const layout = remove(view.layout, plugin);
  return layout === view.layout ? view : { ...view, layout };
}

/**
 * `view` without the panes `gone` names. The panes around them keep their sizes. If the front pane went, the first
 * one in layout order takes its place.
 */
export function close(view: View, gone: readonly number[]): View {
  const layout = prune(view.layout, (key) => typeof key !== "number" || !gone.includes(key));
  const placed = leaves(layout);
  const viewers: View["viewers"] = {};
  for (const id of placed) viewers[id] = view.viewers[id];
  const active =
    view.active !== undefined && placed.includes(view.active) ? view.active : placed[0];
  return { ...view, active, layout, viewers };
}

/**
 * `view` with the split at `path` giving its first child `share`. Panes `keep` rejects (those of items the Doc has
 * closed, or plugin mounts no longer registered) leave first, so a view never holds a viewer its layout does not place.
 */
export function resized(
  view: View,
  path: Path,
  share: number,
  keep: (key: PaneKey) => boolean,
): View {
  const layout = prune(view.layout, keep);
  const placed = leaves(layout);
  const viewers: View["viewers"] = {};
  for (const id of placed) viewers[id] = view.viewers[id];
  const active =
    view.active !== undefined && placed.includes(view.active) ? view.active : placed[0];
  return layout
    ? { ...view, active, viewers, layout: resize(layout, path, share) }
    : { ...view, active, viewers, layout };
}

/** `view` with the pane `key` dropped on the `side` of `target`; a viewer keeps its pin and comes to the front. */
export function moved(view: View, key: PaneKey, target: PaneKey, side: Side): View {
  if (!view.layout) return view;
  const layout = move(view.layout, key, target, side);
  if (layout === view.layout) return view;
  return typeof key === "number" ? { ...view, active: key, layout } : { ...view, layout };
}

/** `view` with the pane `viewer` pinned or unpinned. */
export function pinned(view: View, viewer: number, pin: boolean): View {
  const was = view.viewers[viewer];
  if (!was || was.pinned === pin) return view;
  return { ...view, viewers: { ...view.viewers, [viewer]: { ...was, pinned: pin } } };
}

/** `view` with `viewer` in front. */
export function activated(view: View, viewer: number): View {
  return view.active === viewer || !(viewer in view.viewers) ? view : { ...view, active: viewer };
}

/**
 * The items that had a viewer in `before` and have none in `after`: the Doc still holds them open, and they need
 * a `closeViewer`. An item that keeps a pane, however many it lost, does not.
 */
export function leftWithout(before: View, after: View): string[] {
  const kept = new Set(Object.values(after.viewers).map((viewer) => viewer?.item));
  const items = Object.values(before.viewers).map((viewer) => viewer?.item);
  return [...new Set(items)].filter((item): item is string => !!item && !kept.has(item));
}
