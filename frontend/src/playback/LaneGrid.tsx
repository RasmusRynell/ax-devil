import { useAccess } from "../client/access";
import { useEffect, useMemo, useRef, useState } from "react";
import { choicesOf } from "../export/lanes";
import type { Hidden } from "../viewer/hidden";
import type { LaneDisplay, Picked, Selection, Viewport } from "../lanes/contract";
import { InfoHud } from "./InfoHud";
import { LaneChip } from "../lanes/LaneChip";
import { LaneViewsContext } from "../lanes/LaneMenu";
import { DiffContext, type useDifferences } from "../lanes/LaneMenuDiff";
import type { DifferenceFilter } from "./differenceMasks";
import { VideoPluginMountHost } from "../plugins/mounts";
import { usePluginRegistry } from "../plugins/registry";
import type { SceneSource } from "../viewer/sceneSources";
import { allHidden, LANE_GAP, laneAt, layoutLanes, shownLanes } from "./laneCells";
import type { Geometry } from "./renderer";
import type { PlaybackView } from "./view";
import { VideoCanvas } from "./VideoCanvas";
import { FIT, pictureRect } from "./viewport";

/** The size of an element's content box in CSS pixels, kept current. */
function useSize() {
  const element = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const box = element.current;
    if (!box) return;
    const observer = new ResizeObserver(([entry]) =>
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height }),
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  return [element, size] as const;
}

/**
 * The picture in a grid of lane cells, each with its out-of-frame header (and the info HUD, when asked for). Lanes
 * the user hid leave the grid and stop being sent. With `only` the grid lays out that lane alone and the others keep
 * being sent, so they play on out of sight.
 */
export function LaneGrid({
  stream,
  view,
  name,
  title,
  anchor,
  entry,
  bound,
  hidden,
  only = null,
  info = false,
  live = false,
  onHide,
  onFullscreen,
  onContextLane,
  onExport,
  onPoint,
  onPick,
  viewport,
  onViewport,
  objectDetails,
  laneNames = true,
  comparisons,
  diff,
  onHover,
  onSelect,
  onDrawn,
}: {
  stream: LaneDisplay;
  view: PlaybackView;
  name: string;
  /** The viewer's title: a single lane named the same needs no name tag. */
  title?: string;
  /** Names the elements over the pictures for other windows' pointers; see `VideoCanvas`. */
  anchor: string;
  /** The entry the lanes belong to, as the workspace names it. */
  entry: string;
  /** Viewer offered to the lane's plugin overlays. */
  bound?: SceneSource;
  hidden: Hidden;
  /** Shows this lane alone, filling the grid, while it is shown at all. */
  only?: number | null;
  /** Shows the info HUD over every lane's picture, in place of the lane's name. */
  info?: boolean;
  /** The lanes are live: their menus offer only what a live lane has, which is sticky. */
  live?: boolean;
  /** Hides a lane by its label; absent for a seat that may not change the workspace. */
  onHide?: (label: string) => void;
  onFullscreen?: (lane: number) => void;
  onContextLane?: (lane: number) => void;
  /** Exports one lane, which each lane's menu then offers; absent where nothing is exported (a live viewer). */
  onExport?: (lane: number) => void;
  /** Told which lane the pointer is over (null: none) and which lane a press landed on. */
  onPoint?: (lane: number | null) => void;
  onPick?: (lane: number) => void;
  /** The zoom and pan of every lane's picture; see `VideoCanvas` for the gestures that ask to change it. */
  viewport?: Viewport;
  onViewport?: (viewport: Viewport) => void;
  /** Whether pointing at an object reports it (hover and click); on unless false. */
  objectDetails?: boolean;
  /** Whether each lane's chip shows its name; on unless false. */
  laneNames?: boolean;
  /** Host-only display names keyed by the original lane label. */
  comparisons?: ReadonlyMap<string, string>;
  diff?: ReturnType<typeof useDifferences> & { filter?: DifferenceFilter };
  onHover?: (picked: Picked | null) => void;
  onSelect?: (selection: Selection) => void;
  /** Called after every draw with the pictures' geometry, to place outlines over the objects. */
  onDrawn?: (geometry: Geometry) => void;
}) {
  const [box, size] = useSize();
  const [measure, row] = useSize();
  const { lanes } = view;
  // Store deviations from mount defaults so late plugin registration works too.
  const { video } = usePluginRegistry();
  const videoViews = live ? video.filter((plugin) => plugin.live) : video;
  const [overrides, setOverrides] = useState<ReadonlySet<string>>(new Set());
  const toggleLayer = (key: string) =>
    setOverrides((now) => {
      const next = new Set(now);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const viewsOn = (label: string) =>
    videoViews.filter(
      (plugin) => overrides.has(`${label}|${plugin.fullId}`) !== Boolean(plugin.defaultOn),
    );
  const { owner } = useAccess();
  const shown = useMemo(() => shownLanes(lanes, hidden, entry), [lanes, hidden, entry]);
  const single = lanes[shown[0]];
  const hideName = !laneNames || info || (shown.length === 1 && single.label === title);
  const noHeader = shown.length === 1 && hideName && single.source === null;
  const header = noHeader ? 0 : row.height;
  const aspect = view.width > 0 && view.height > 0 ? view.width / view.height : undefined;
  const slots = useMemo(
    () =>
      layoutLanes(
        only !== null && shown.includes(only) ? [only] : shown,
        size.width,
        size.height,
        LANE_GAP,
        aspect,
        header,
      ),
    [shown, only, size, aspect, header],
  );
  // Inset once, before device-pixel conversion. Drawing, picking, outlines, plugins and remote pointers share these cells.
  const cells = useMemo(
    () =>
      slots.map(({ lane, rect }) => {
        const inset = Math.min(header, rect.height);
        return { lane, rect: { ...rect, y: rect.y + inset, height: rect.height - inset } };
      }),
    [slots, header],
  );
  const laneOf = (event: { clientX: number; clientY: number }) => {
    const at = (box.current as HTMLDivElement).getBoundingClientRect();
    return laneAt(slots, event.clientX - at.left, event.clientY - at.top);
  };
  useEffect(() => {
    lanes.forEach((lane, index) => {
      const visible = shown.includes(index);
      if (lane.settings.visible !== visible) stream.setLane(index, { visible });
    });
  }, [stream, lanes, shown]);
  return (
    <div
      ref={box}
      className="absolute inset-0 flex"
      onPointerMove={(event) => {
        if ((event.target as Element | null)?.closest('[role="dialog"]')) return;
        onPoint?.(laneOf(event));
      }}
      onPointerLeave={() => onPoint?.(null)}
      onPointerDown={(event) => {
        if ((event.target as Element | null)?.closest('[role="dialog"]')) return;
        const lane = laneOf(event);
        if (lane !== null) onPick?.(lane);
      }}
    >
      <span ref={measure} aria-hidden className="invisible absolute h-row" />
      <VideoCanvas
        differences={diff?.filter}
        stream={stream}
        label={name}
        anchor={anchor}
        cells={cells}
        viewport={viewport}
        onViewport={onViewport}
        objectDetails={objectDetails}
        onHover={onHover}
        onSelect={onSelect}
        onDrawn={onDrawn}
      />
      {bound &&
        cells.flatMap(({ lane: index, rect: cell }) => {
          const pic =
            view.width > 0 && view.height > 0 ? pictureRect(cell, view, viewport ?? FIT) : cell;
          const bounds = {
            x: pic.x - cell.x,
            y: pic.y - cell.y,
            width: pic.width,
            height: pic.height,
          };
          return viewsOn(lanes[index].label).map((plugin) => (
            <div
              key={`${lanes[index].label}|${plugin.fullId}`}
              className="pointer-events-none absolute overflow-hidden"
              style={{
                left: cell.x,
                top: cell.y,
                width: cell.width,
                height: cell.height,
              }}
            >
              <VideoPluginMountHost
                name={plugin.fullId}
                render={plugin.render}
                viewer={bound}
                live={live}
                slot={lanes[index].slot}
                pictureRect={bounds}
              />
            </div>
          ));
        })}
      {slots.map(({ lane: index, rect: cell }) => (
        <div
          key={lanes[index].label}
          className={`pointer-events-none absolute flex flex-col items-start overflow-hidden ${slots.length > 1 ? "ring-1 ring-inset ring-canvas-line/50" : ""}`}
          style={{ left: cell.x, top: cell.y, width: cell.width, height: cell.height }}
        >
          <div
            data-lane-header={index}
            className="pointer-events-auto w-full shrink-0 overflow-hidden"
            style={{ height: Math.min(header, cell.height) }}
            onPointerDown={(event) => event.stopPropagation()}
            onContextMenu={() => onContextLane?.(index)}
          >
            <LaneViewsContext
              value={
                bound && videoViews.length > 0
                  ? {
                      views: videoViews,
                      shown: new Set(viewsOn(lanes[index].label).map((plugin) => plugin.fullId)),
                      toggle: (name) => toggleLayer(`${lanes[index].label}|${name}`),
                    }
                  : null
              }
            >
              <DiffContext value={diff?.controls(index) ?? null}>
                <LaneChip
                  lane={lanes[index]}
                  name={comparisons?.get(lanes[index].label)}
                  catalogs={view.catalogs}
                  cadence={view.cadence}
                  hideName={hideName}
                  live={live}
                  stage={{ position: shown.indexOf(index) + 1, count: shown.length }}
                  onChange={(change) => stream.setLane(index, change)}
                  onApplyAll={
                    lanes.filter((lane) => lane.source !== null).length > 1
                      ? () => void stream.applyToAll(index, owner)
                      : undefined
                  }
                  onReload={() => stream.reloadCatalog(index)}
                  onDismissCatalogAction={() => stream.dismissCatalogAction(index)}
                  onHide={onHide && (() => onHide(lanes[index].label))}
                  fullscreen={only !== null}
                  onFullscreen={onFullscreen && !noHeader ? () => onFullscreen(index) : undefined}
                  onExport={
                    onExport && {
                      run: () => onExport(index),
                      waits: !!choicesOf(lanes).find((choice) => choice.lane === index)?.cold,
                    }
                  }
                />
              </DiffContext>
            </LaneViewsContext>
          </div>
          {info && (
            <div className="flex min-h-0 max-w-full flex-col p-inset">
              <InfoHud stream={stream} view={view} lane={index} />
            </div>
          )}
        </div>
      ))}
      {allHidden(lanes, shown) && (
        <p role="status" className="m-auto text-on-canvas-muted">
          All lanes are hidden
        </p>
      )}
    </div>
  );
}
