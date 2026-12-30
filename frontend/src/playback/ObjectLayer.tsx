import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { elideMiddle, GAP, LABEL_CEILING, labelRoom, MARGIN, placeChip } from "./chipPlacement";
import { useEntitySnapshot, type SnapshotSource } from "./entitySnapshot";
import type { Picked, Selection } from "../lanes/contract";
import { strokeWidth, type Outline } from "./outlines";
import type { CellRect, Geometry } from "./renderer";

/** How the canvas reports to the layer; the layer renders by itself, so the viewer does not render per frame. */
export type ObjectLayerHandle = {
  /** The object under the pointer changed (`null`: none). */
  hover(picked: Picked | null): void;
  /** The pictures were drawn: outlines follow the objects. */
  drawn(geometry: Geometry): void;
};

const NO_OUTLINES: readonly Outline[] = [];

const sameRect = (a: CellRect, b: CellRect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const sameOutlines = (a: readonly Outline[], b: readonly Outline[]): boolean =>
  a.length === b.length &&
  a.every(
    (outline, i) =>
      outline.lane === b[i].lane &&
      outline.kind === b[i].kind &&
      outline.scale === b[i].scale &&
      sameRect(outline.rect, b[i].rect) &&
      (outline.clip && b[i].clip ? sameRect(outline.clip, b[i].clip) : outline.clip === b[i].clip),
  );

/** The dot's color by `Picked.category`, written out so the stylesheet generates them. */
const DOTS = [
  "bg-category-0",
  "bg-category-1",
  "bg-category-2",
  "bg-category-3",
  "bg-category-4",
  "bg-category-5",
  "bg-category-6",
  "bg-category-7",
];

/**
 * The chip beside the hovered object: a dot in the class's color, the id and class, the
 * facts, and the entity's latest cropped snapshot when available. It sits on the side of the object with the most room,
 * kept inside the layer. The id and class are elided in the middle and the facts at the end when the layer is too
 * narrow for them.
 */
function Chip({ picked, snapshots }: { picked: Picked; snapshots?: SnapshotSource }) {
  const chip = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const detail = useRef<HTMLSpanElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const snapshot = useEntitySnapshot(snapshots, picked.entity, picked.lane);
  const [imageLoads, setImageLoads] = useState(0);
  // Cached fitted chip metrics so moving-object frame updates only reposition without forcing text reflows.
  const fitted = useRef<{
    label: string;
    detail: string | null;
    snapshot: string | null;
    imageLoads: number;
    layerWidth: number;
    width: number;
    height: number;
  } | null>(null);
  useLayoutEffect(() => {
    const element = chip.current;
    const name = label.current;
    const facts = detail.current;
    const layer = element?.parentElement;
    if (!element || !name || !layer) return;
    const layerWidth = layer.clientWidth;
    const layerHeight = layer.clientHeight;
    const prev = fitted.current;
    let width: number;
    let height: number;
    if (
      prev &&
      prev.label === picked.label &&
      prev.detail === (picked.detail ?? null) &&
      prev.snapshot === (snapshot ?? null) &&
      prev.imageLoads === imageLoads &&
      prev.layerWidth === layerWidth
    ) {
      width = prev.width;
      height = prev.height;
    } else {
      // The text at its full length first, then fitted into the layer.
      if (facts) facts.style.maxWidth = "";
      name.textContent = "0".repeat(LABEL_CEILING);
      const ceiling = name.offsetWidth;
      name.textContent = picked.label;
      const factsWidth = facts?.offsetWidth ?? 0;
      const gap = facts ? GAP : 0;
      const rowWidth = row.current?.offsetWidth ?? element.offsetWidth;
      const contentWidth = Math.max(rowWidth, image.current?.offsetWidth ?? 0);
      const outerChrome = element.offsetWidth - contentWidth;
      const chrome = outerChrome + (rowWidth - name.offsetWidth - factsWidth - gap);
      const room = layerWidth - 2 * MARGIN - chrome;
      const wanted = labelRoom(room, factsWidth, ceiling);
      name.textContent = elideMiddle(picked.label, (text) => {
        name.textContent = text;
        return name.offsetWidth <= wanted;
      });
      if (facts) facts.style.maxWidth = `${Math.max(0, room - name.offsetWidth - GAP)}px`;
      width = element.offsetWidth;
      height = element.offsetHeight;
      fitted.current = {
        label: picked.label,
        detail: picked.detail ?? null,
        snapshot: snapshot ?? null,
        imageLoads,
        layerWidth,
        width,
        height,
      };
    }
    const { left, top } = placeChip(
      picked.box,
      { width, height },
      { width: layerWidth, height: layerHeight },
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }, [picked, snapshot, imageLoads]);
  return (
    <div
      ref={chip}
      role="tooltip"
      className="absolute flex w-max flex-col gap-s rounded-control border border-canvas-chip-line bg-canvas-chip p-s"
    >
      <div ref={row} className="flex w-max items-center gap-s whitespace-nowrap">
        <span aria-hidden className={`size-m shrink-0 rounded-full ${DOTS[picked.category]}`} />
        <span ref={label} className="font-mono text-aside text-on-canvas">
          {picked.label}
        </span>
        {picked.detail && (
          <span
            ref={detail}
            className="ml-s overflow-hidden text-small text-ellipsis text-on-canvas-muted"
          >
            {picked.detail}
          </span>
        )}
      </div>
      {snapshot && (
        <img
          ref={image}
          src={snapshot}
          alt={`Snapshot of ${picked.label}`}
          onLoad={() => setImageLoads((n) => n + 1)}
          className="max-h-32 max-w-40 self-center rounded-sm object-contain"
        />
      )}
    </div>
  );
}

/**
 * The hover chip and the outlines of the hovered and the selected objects, laid over the canvas as plain elements:
 * UI, so never part of an export. While `objectDetails` is off it shows nothing.
 */
export function ObjectLayer({
  selection,
  objectDetails,
  handle,
  snapshots,
}: {
  selection: Selection;
  objectDetails: boolean;
  handle: Ref<ObjectLayerHandle>;
  /** Optional source for entity snapshot thumbnails shown in the hover chip. */
  snapshots?: SnapshotSource;
}) {
  const geometry = useRef<Geometry | null>(null);
  const hovered = useRef<Picked | null>(null);
  const latest = useRef({ selection, objectDetails });
  const [outlines, setOutlines] = useState<readonly Outline[]>(NO_OUTLINES);
  const [chip, setChip] = useState<Picked | null>(null);

  const refresh = () => {
    const { selection: chosen, objectDetails: on } = latest.current;
    const next = (on && geometry.current?.boxes(chosen, hovered.current)) || NO_OUTLINES;
    setOutlines((now) => (sameOutlines(now, next) ? now : next));
  };
  useImperativeHandle(handle, () => ({
    hover(picked) {
      hovered.current = latest.current.objectDetails ? picked : null;
      setChip(hovered.current);
      refresh();
    },
    drawn(next) {
      geometry.current = next;
      refresh();
    },
  }));
  useEffect(() => {
    latest.current = { selection, objectDetails };
    if (!objectDetails) {
      hovered.current = null;
      setChip(null);
    }
    refresh();
  }, [selection, objectDetails]);

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      {outlines.map(({ lane, rect, clip, kind, scale }, i) => {
        const stroke = strokeWidth(kind, scale);
        return (
          <div
            key={`${lane}:${kind}:${i}`}
            className={`absolute overflow-hidden ${clip ? "" : "inset-0"}`}
            style={clip && { left: clip.x, top: clip.y, width: clip.width, height: clip.height }}
          >
            <div
              data-outline={kind}
              className={`absolute ${kind === "hover" ? "bg-on-canvas/12" : ""}`}
              style={{
                left: rect.x - (clip?.x ?? 0),
                top: rect.y - (clip?.y ?? 0),
                width: rect.width,
                height: rect.height,
              }}
            >
              {/* The stroke is centered on the contour, half inside and half out; the wrapper cuts it to the cell. */}
              <svg aria-hidden className="absolute inset-0 size-full overflow-visible">
                <rect
                  width="100%"
                  height="100%"
                  fill="none"
                  strokeWidth={stroke}
                  className="stroke-on-canvas"
                />
              </svg>
            </div>
          </div>
        );
      })}
      {chip && <Chip picked={chip} snapshots={snapshots} />}
    </div>
  );
}
