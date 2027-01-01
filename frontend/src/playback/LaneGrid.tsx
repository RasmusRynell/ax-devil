import { useAccess } from "../client/access";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { choicesOf } from "../export/lanes";
import type { Hidden } from "../viewer/hidden";
import type { LaneDisplay, Picked, Selection, Viewport } from "../lanes/contract";
import { PaneActiveContext } from "../viewer/actions";
import { PaneHeader } from "../viewer/PaneHeader";
import { OverlayHeader, PictureName } from "./OverlayHeader";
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
 * The picture in a grid of lane cells, with one set of controls for the selected picture. Lanes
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
  onShow,
  selected,
  onChoose,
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
  onShow?: (label: string) => void;
  selected?: number | null;
  onChoose?: (index: number) => void;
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
  const header = useContext(PaneHeader);
  const active = useContext(PaneActiveContext);
  const local = !header || only !== null;
  const current = selected ?? shown[0] ?? null;
  const space = local || !row.height ? Infinity : header.width / row.height;
  const names = laneNames && !info;
  const grouped =
    names &&
    only === null &&
    ((shown.length === 2 && space >= 24) || (shown.length === 3 && space >= 30));
  const caption = (index: number) => comparisons?.get(lanes[index].label) ?? lanes[index].label;
  // A plain video is already named by the pane. Its file name can differ from the workspace label.
  const alias =
    current !== null &&
    ((lanes.length === 1 && lanes[current].source === null) ||
      [title, name, header?.title].includes(caption(current)));
  const choose = (index: number) => onChoose?.(index);
  const picture = (index: number) => (
    <PictureName
      key={lanes[index].label}
      lane={lanes[index]}
      name={caption(index)}
      showName={names}
      active={current === index}
      onCanvas={!grouped || local}
      difference={diff?.controls(index)?.active}
      onChoose={() => choose(index)}
    />
  );
  const controls = (index: number) => (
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
          hideName
          onCanvas={local}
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
          onFullscreen={onFullscreen ? () => onFullscreen(index) : undefined}
          onExport={
            onExport && {
              run: () => onExport(index),
              waits: !!choicesOf(lanes).find((choice) => choice.lane === index)?.cold,
            }
          }
        />
      </DiffContext>
    </LaneViewsContext>
  );
  // Drawing, picking, outlines, plugin layers and remote pointers all use the full cell.
  const aspect = view.width > 0 && view.height > 0 ? view.width / view.height : undefined;
  const cells = useMemo(
    () =>
      layoutLanes(
        only !== null && shown.includes(only) ? [only] : shown,
        size.width,
        size.height,
        LANE_GAP,
        aspect,
      ),
    [shown, only, size, aspect],
  );
  const laneOf = (event: { clientX: number; clientY: number }) => {
    const at = (box.current as HTMLDivElement).getBoundingClientRect();
    return laneAt(cells, event.clientX - at.left, event.clientY - at.top);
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
      data-lane-width={size.width}
      data-lane-height={size.height}
      className="absolute inset-0 flex"
      onPointerMove={(event) => {
        if ((event.target as Element | null)?.closest('[role="dialog"]')) return;
        onPoint?.(laneOf(event));
      }}
      onPointerLeave={() => onPoint?.(null)}
      onContextMenu={(event) => {
        // A context menu can be opened independently of the last hovered lane.
        const lane = laneOf(event);
        if (lane !== null) onContextLane?.(lane);
      }}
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
              data-lane-label={lanes[index].label}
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
      {cells.map(({ lane: index, rect: cell }) => (
        <div
          key={lanes[index].label}
          role="group"
          aria-label={caption(index)}
          aria-current={(active && current === index) || undefined}
          data-lane={index}
          data-lane-label={lanes[index].label}
          className="pointer-events-none absolute flex flex-col items-start overflow-hidden picture-edge"
          style={{ left: cell.x, top: cell.y, width: cell.width, height: cell.height }}
        >
          {cells.length > 1 && !grouped && (
            <div className="flex max-w-full p-s">{picture(index)}</div>
          )}
          {info && (
            <div className="flex min-h-0 max-w-full flex-col p-inset">
              <InfoHud stream={stream} view={view} lane={index} />
            </div>
          )}
        </div>
      ))}
      <OverlayHeader
        lanes={lanes}
        shown={shown}
        selected={current}
        space={space}
        names={names && !alias}
        grouped={grouped}
        caption={caption}
        picture={picture}
        local={local}
        fullscreen={only !== null}
        onHide={onHide}
        onShow={onShow}
        onChoose={choose}
        onContextLane={onContextLane}
        difference={current !== null && diff?.controls(current)?.active}
      >
        {current !== null && (
          // Beside picture names only the names give way; the buttons would spill onto their neighbors.
          <div key={lanes[current].label} className={grouped ? "shrink-0" : "min-w-0"}>
            {controls(current)}
          </div>
        )}
      </OverlayHeader>
      {allHidden(lanes, shown) && (
        <p role="status" className="m-auto text-video-muted">
          All lanes are hidden
        </p>
      )}
    </div>
  );
}
