import { useEffect, useRef, useState } from "react";
import { Icon } from "../kit/Icon";
import { TONE } from "../kit/look";
import type { LaneDisplay, LaneFrame, Picked, Selection, Viewport } from "../lanes/contract";
import {
  RendererUnavailable,
  VideoRenderer,
  type CellRect,
  type Geometry,
  type LaneCell,
  type Point,
} from "./renderer";
import { FIT, ZOOM_STEP, pictureRect } from "./viewport";

/** A pointer that moves farther than this many CSS pixels between press and release dragged; it did not click. */
const CLICK_SLOP = 3;

/** Whether two hovered objects are the same object in the same place. */
function samePicked(a: Picked | null, b: Picked | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.lane === b.lane &&
    a.source === b.source &&
    a.sample === b.sample &&
    a.row === b.row &&
    a.entity === b.entity &&
    a.box.x === b.box.x &&
    a.box.y === b.box.y &&
    a.box.width === b.box.width &&
    a.box.height === b.box.height
  );
}

/** Where the cells are, as text, to tell a layout that moved from one that was merely rebuilt. */
function cellsKey(cells: readonly LaneLayout[] | undefined): string | undefined {
  return cells
    ?.map(({ lane, rect }) => `${lane}:${rect.x},${rect.y},${rect.width},${rect.height}`)
    .join(" ");
}

/** The object clicked, as a selection. */
function selectionOf(picked: Picked | null): Selection {
  return picked && { lane: picked.lane, source: picked.source, entity: picked.entity };
}

/** Where a lane is drawn, in CSS pixels from the canvas's top-left corner. */
export type LaneLayout = { lane: number; rect: CellRect };

/** The size in device pixels that a resize observation reports. */
function devicePixels(entry: ResizeObserverEntry): [number, number] {
  const exact = entry.devicePixelContentBoxSize?.[0];
  if (exact) return [exact.inlineSize, exact.blockSize];
  return [
    Math.round(entry.contentRect.width * devicePixelRatio),
    Math.round(entry.contentRect.height * devicePixelRatio),
  ];
}

/** The cells in device pixels of the canvas as it is now, edges rounded so neighbouring cells share them. */
function deviceCells(
  cells: readonly LaneLayout[] | undefined,
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): LaneCell[] | null {
  if (!cells) return null;
  const across = width / Math.max(1, canvas.clientWidth);
  const down = height / Math.max(1, canvas.clientHeight);
  return cells.map(({ lane, rect }) => {
    const x = Math.round(rect.x * across);
    const y = Math.round(rect.y * down);
    return {
      lane,
      rect: {
        x,
        y,
        width: Math.round((rect.x + rect.width) * across) - x,
        height: Math.round((rect.y + rect.height) * down) - y,
      },
    };
  });
}

/**
 * Elements laid exactly over the picture, one per cell, for other windows' pointers: a pointer lands on the same
 * image pixel at any window size, whatever the bars around the picture. Without `cells` one fills the space.
 */
function Anchors({
  anchor,
  picture,
  cells,
  viewport,
}: {
  anchor: string;
  picture: { width: number; height: number };
  cells: readonly LaneLayout[] | undefined;
  viewport: Viewport;
}) {
  if (!cells)
    return (
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 flex items-center justify-center [container-type:size]"
      >
        <div
          data-cursor-id={anchor}
          className="pointer-events-auto"
          style={{
            aspectRatio: `${picture.width} / ${picture.height}`,
            width: `min(100cqw, calc(100cqh * ${picture.width} / ${picture.height}))`,
          }}
        />
      </div>
    );
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      {cells.map(({ lane, rect }) => {
        const shown = pictureRect(rect, picture, viewport);
        // A zoomed picture reaches past its cell; the part outside answers to no pointer, and the surface's clip keeps
        // it from adding to the page's scrollable area.
        const cut = (outside: number) => Math.max(0, outside);
        const clip = [
          cut(rect.y - shown.y),
          cut(shown.x + shown.width - rect.x - rect.width),
          cut(shown.y + shown.height - rect.y - rect.height),
          cut(rect.x - shown.x),
        ];
        return (
          <div
            key={lane}
            data-cursor-id={`${anchor}:${lane}`}
            className="pointer-events-auto absolute"
            style={{
              left: shown.x,
              top: shown.y,
              width: shown.width,
              height: shown.height,
              clipPath: clip.some(Boolean)
                ? `inset(${clip.map((px) => `${px}px`).join(" ")})`
                : undefined,
            }}
          />
        );
      })}
    </div>
  );
}

/**
 * The picture the stream presents, drawn at the screen's pixel density into each lane's cell with that lane's
 * marks over it; without `cells`, one cell for lane 0 fills the space. A browser without WebGL2 says so instead.
 * `anchor` names the `data-cursor-id` of the elements over the pictures; with `cells` each gets `:<lane>` after it.
 *
 * `viewport` zooms and pans every picture; the wheel zooms toward the pointer, a drag pans a zoomed picture and a
 * double click resets, each asking for the new viewport through `onViewport`. While `objectDetails` is on, the
 * object under the pointer is reported to `onHover` (null: none), a click that was not a drag to `onSelect`
 * (null: empty picture; a click off the pictures selects nothing), and `onDrawn` gets the geometry of the pictures after every draw. As in the reference, the
 * hovered object is dropped when the canvas resizes, zooms or pans, or the pointer leaves, and found again when the
 * pointer moves or the next picture arrives.
 */
export function VideoCanvas({
  stream,
  differences,
  label,
  anchor,
  cells,
  viewport = FIT,
  onViewport,
  objectDetails = true,
  onHover,
  onSelect,
  onDrawn,
}: {
  stream: LaneDisplay;
  differences?: (lanes: readonly (LaneFrame | undefined)[]) => readonly (LaneFrame | undefined)[];
  label: string;
  anchor: string;
  cells?: readonly LaneLayout[];
  viewport?: Viewport;
  onViewport?: (viewport: Viewport) => void;
  objectDetails?: boolean;
  onHover?: (picked: Picked | null) => void;
  onSelect?: (selection: Selection) => void;
  onDrawn?: (geometry: Geometry) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<VideoRenderer | null>(null);
  const filter = useRef(differences);
  useEffect(() => {
    if (filter.current === differences) return;
    filter.current = differences;
    stream.represent();
  }, [differences, stream]);
  const layout = useRef(cells);
  const resize = useRef<(() => void) | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [picture, setPicture] = useState<{ width: number; height: number } | null>(null);
  // What the handlers below need to be current without registering them again.
  const live = useRef({ objectDetails, onViewport, onHover, onSelect, onDrawn });
  const shown = useRef(viewport);
  const hovered = useRef<Picked | null>(null);
  const pointer = useRef<Point | null>(null);
  /** Whether the pointer may be over an object; the moves and pictures that follow a drop set it again. */
  const armed = useRef(false);
  const press = useRef<{ start: Point; last: Point; dragged: boolean } | null>(null);
  /** Suppress only the click produced by releasing a drag. */
  const suppressClick = useRef(false);

  const pointAt = (event: { clientX: number; clientY: number }): Point => {
    const at = (box.current as HTMLDivElement).getBoundingClientRect();
    return { x: event.clientX - at.left, y: event.clientY - at.top };
  };
  const hover = () => {
    const at = pointer.current;
    const picking = armed.current && live.current.objectDetails && at && !press.current?.dragged;
    const next = (picking && renderer.current?.pick(at.x, at.y)) || null;
    if (samePicked(hovered.current, next)) return;
    hovered.current = next;
    live.current.onHover?.(next);
  };
  /** Drops the hovered object until the pointer moves or a picture arrives. */
  const drop = () => {
    armed.current = false;
    hover();
  };
  const change = (next: Viewport) => {
    const ask = live.current.onViewport;
    if (!ask || next === shown.current) return;
    shown.current = next;
    ask(next);
  };

  live.current = { objectDetails, onViewport, onHover, onSelect, onDrawn };
  useEffect(() => {
    hover();
  }, [objectDetails]);
  useEffect(() => {
    shown.current = viewport;
    renderer.current?.setViewport(viewport);
    drop();
  }, [viewport]);
  useEffect(() => {
    if (cellsKey(layout.current) === cellsKey(cells)) return;
    layout.current = cells;
    drop();
    resize.current?.();
  }, [cells]);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let size: [number, number] | undefined;
    const fit = () => {
      if (!size) return;
      const [width, height] = size;
      const grid = deviceCells(layout.current, element, width, height);
      if (renderer.current) return renderer.current.resize(width, height, grid);

      // The canvas and grid are measured separately. Attaching presents the held frame immediately.
      if (
        !width ||
        !height ||
        (grid && !grid.some(({ rect }) => rect.width > 0 && rect.height > 0))
      )
        return;
      let current: VideoRenderer;
      try {
        current = new VideoRenderer(element);
      } catch (error) {
        if (error instanceof RendererUnavailable) return setUnavailable(error.message);
        throw error;
      }
      renderer.current = current;
      current.onDrawn = () => {
        hover();
        live.current.onDrawn?.(current);
      };
      current.setViewport(shown.current);
      current.resize(width, height, grid);
      stream.setSurface({
        present: (frame, lanes) => {
          armed.current = true;
          current.present(frame, filter.current ? filter.current(lanes) : lanes);
          const { width, height } = frame;
          setPicture((now) =>
            now?.width === width && now.height === height ? now : { width, height },
          );
        },
      });
    };
    resize.current = fit;
    const observer = new ResizeObserver(([entry]) => {
      size = devicePixels(entry);
      drop();
      resize.current?.();
    });
    observer.observe(element, { box: "device-pixel-content-box" });
    // Page zoom changes the pixel density without always changing the canvas's device size; overlays follow it.
    let density: MediaQueryList;
    const redrawOnDensity = () => {
      drop();
      renderer.current?.redraw();
      watchDensity();
    };
    const watchDensity = () => {
      density?.removeEventListener("change", redrawOnDensity);
      density = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
      density.addEventListener("change", redrawOnDensity, { once: true });
    };
    watchDensity();
    const detach = () => {
      stream.setSurface(null);
      resize.current = null;
      if (renderer.current) renderer.current.onDrawn = null;
      renderer.current = null;
    };
    const lost = (event: Event) => {
      event.preventDefault();
      detach();
    };
    const restored = () => {
      resize.current = fit;
      fit();
    };
    // Not a React handler, which is passive and could not keep the page from zooming under the pointer.
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const current = renderer.current;
      if (!current) return;
      const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 33 : 1;
      const notches = Math.max(-1, Math.min(1, (-event.deltaY * lines) / 100));
      drop();
      change(current.zoomAt(shown.current, ZOOM_STEP ** notches, pointAt(event)));
    };
    const surface = box.current as HTMLDivElement;
    surface.addEventListener("wheel", wheel, { passive: false });
    element.addEventListener("webglcontextlost", lost);
    element.addEventListener("webglcontextrestored", restored);
    return () => {
      surface.removeEventListener("wheel", wheel);
      element.removeEventListener("webglcontextlost", lost);
      element.removeEventListener("webglcontextrestored", restored);
      density.removeEventListener("change", redrawOnDensity);
      observer.disconnect();
      renderer.current?.dispose();
      detach();
    };
  }, [stream, unavailable]);
  if (unavailable)
    return (
      <div
        role="alert"
        className="absolute inset-0 z-10 flex items-center justify-center overflow-auto bg-video-field p-xl"
      >
        <div className="flex max-w-prose flex-col gap-m rounded-popup border-edge border-danger bg-popup p-xl text-fg shadow-float">
          <div className={`flex items-center gap-m font-semibold ${TONE.danger.text}`}>
            <Icon name="triangle-alert" />
            <span>The video cannot be drawn</span>
          </div>
          <p className="m-0 whitespace-pre-line select-text">{unavailable}</p>
        </div>
      </div>
    );
  return (
    <div
      ref={box}
      className={`absolute inset-0 touch-none overflow-clip select-none ${viewport.zoom > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
      onDragStart={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const at = pointAt(event);
        press.current = { start: at, last: at, dragged: false };
        suppressClick.current = false;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const at = pointAt(event);
        pointer.current = at;
        const held = press.current;
        if (!held) {
          armed.current = true;
          return hover();
        }
        if (!held.dragged && Math.hypot(at.x - held.start.x, at.y - held.start.y) <= CLICK_SLOP)
          return;
        held.dragged = true;
        change(
          renderer.current?.panBy(
            shown.current,
            held.start,
            at.x - held.last.x,
            at.y - held.last.y,
          ) ?? shown.current,
        );
        held.last = at;
        drop();
      }}
      onPointerUp={(event) => {
        if (!press.current) return;
        suppressClick.current = press.current.dragged;
        press.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onClick={(event) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        // The second click of a double click resets the viewport; it selects nothing more.
        if (event.detail > 1 || !live.current.objectDetails) return;
        const at = pointAt(event);
        // A click on the bars around a picture changes nothing; on the picture but no object it clears.
        if (!renderer.current?.overPicture(at.x, at.y)) return;
        live.current.onSelect?.(selectionOf(renderer.current.pick(at.x, at.y)));
      }}
      onPointerCancel={() => (press.current = null)}
      onPointerLeave={() => {
        pointer.current = null;
        hover();
      }}
      onDoubleClick={() => change(FIT)}
    >
      <canvas ref={canvas} role="img" aria-label={label} className="absolute inset-0 size-full" />
      {picture && <Anchors anchor={anchor} picture={picture} cells={cells} viewport={viewport} />}
    </div>
  );
}
