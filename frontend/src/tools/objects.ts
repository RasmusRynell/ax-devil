/** The objects of the frame on screen as Frame scope lists them: found in the lane's drawn sample, searched and sorted here. */

import type { FileSortKey, FileSortWire, SearchWire } from "../generated/api";
import type { LaneFrame } from "../lanes/contract";
import type { FrameLeaves } from "../inspect/frameFields";
import { filterRows } from "../present";
import { MOTION_STATES } from "../present/columns";
import type { SearchRecord } from "../search/match";

/** One object of the frame on screen. */
export type FrameObject = {
  id: string;
  className: string;
  /** `moving`, `stationary`, `unknown` or `""`. */
  motion: string;
  score: number | null;
  confidence: number | null;
};

/** What a list is sorted by: both scopes offer `id` and `class`, Frame scope the rest but `first_seen`, File scope that. */
export type SortKey = FileSortKey | "score" | "confidence" | "motion";

/** A sort and its direction. */
export type Sort = { key: SortKey; descending: boolean };

const FILE_KEYS: ReadonlySet<SortKey> = new Set<FileSortKey>(["id", "class", "first_seen"]);

/** Whether the backend can sort by `sort`: all of File scope's can. */
export const isFileSort = (sort: Sort): sort is FileSortWire => FILE_KEYS.has(sort.key);

const number = (value: number): number | null => (Number.isNaN(value) ? null : value);

/** What an object with no class is called. */
export const UNKNOWN_CLASS = "unknown";

/** The id of every object `frame` drew, before the lane's class toggles and filter; none when the lane drew nothing. */
export function drawnIds(frame: LaneFrame | undefined): Set<string> {
  const ids = new Set<string>();
  if (!frame) return ids;
  const { columns } = frame;
  for (let row = 0; row < columns.rows; row++)
    ids.add(columns.strings.string(columns.entityId[row]));
  return ids;
}

/** The objects `frame` shows after the lane's class toggles and frame filter; none when the lane drew nothing. */
export function frameObjects(frame: LaneFrame | undefined): FrameObject[] {
  if (!frame) return [];
  const { columns } = frame;
  const { strings } = columns;
  const kept = filterRows(columns, frame.filter, frame.classMask);
  // Decoding a string allocates, and a frame has a handful of classes for thousands of objects.
  const classes = new Map<number, string>();
  const classOf = (id: number): string => {
    let name = classes.get(id);
    if (name === undefined) classes.set(id, (name = strings.string(id)));
    return name;
  };
  return Array.from(kept.rows.subarray(0, kept.count), (row) => ({
    id: strings.string(columns.entityId[row]),
    className: columns.classId[row] < 0 ? UNKNOWN_CLASS : classOf(columns.classId[row]),
    motion: columns.motion[row] === 0 ? "" : MOTION_STATES[columns.motion[row] - 1],
    score: number(columns.score[row]),
    confidence: number(columns.confidence[row]),
  }));
}

/** The paths every Frame object has whatever the search, so that a search naming only these asks the backend nothing. */
const LIGHT_PATHS: ReadonlySet<string> = new Set(["id", "class"]);

/**
 * The field paths `search` names, in lower case without repeats, when any of them needs the object's inspected leaves
 * (`debug.vendor.id`, `score`, `rgb.r`); none when it names only `id` and `class`. Once the leaves are read every
 * path is searched in them, `id` and `class` too: `id` also names `debug.vendor.id`.
 */
export function inspectedPaths(search: SearchWire): string[] {
  const paths = search.groups
    .flat()
    .flatMap(({ path }) => (path === null ? [] : [path.toLowerCase()]));
  return paths.every((path) => LIGHT_PATHS.has(path)) ? [] : [...new Set(paths)];
}

/**
 * What a search looks at in an object: its id and class, then the leaves the backend read at the paths the search
 * names (`leaves`, keyed by `group.path`); and its id, class and motion state as text.
 */
export function recordOf(object: FrameObject, leaves?: FrameLeaves | null): SearchRecord {
  const { id, className, motion } = object;
  return {
    fields: { ...leaves?.get(id), id: [id], class: [className] },
    text: motion === "" ? [id, className] : [id, className, motion],
  };
}

/** Ids order with digit runs by value, so `id9` comes before `id10`. */
const byId = new Intl.Collator(undefined, { numeric: true }).compare;

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/**
 * Fast path for `byId` on ASCII strings sharing a prefix and ending in distinct safe-integer digit suffixes; every
 * other pair (non-ASCII, non-digit suffix, equal value, or >15 digits) falls back to `Intl.Collator`.
 */
function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  const aLen = a.length;
  const bLen = b.length;
  const minLen = aLen < bLen ? aLen : bLen;
  let i = 0;
  while (i < minLen) {
    const ca = a.charCodeAt(i);
    if (ca >= 128) return byId(a, b);
    if (ca !== b.charCodeAt(i)) break;
    i++;
  }
  while (i > 0 && isDigit(a.charCodeAt(i - 1))) i--;
  if (i >= aLen || i >= bLen || aLen - i > 15 || bLen - i > 15) return byId(a, b);
  let na = 0;
  for (let ia = i; ia < aLen; ia++) {
    const c = a.charCodeAt(ia);
    if (!isDigit(c)) return byId(a, b);
    na = na * 10 + (c - 48);
  }
  let nb = 0;
  for (let ib = i; ib < bLen; ib++) {
    const c = b.charCodeAt(ib);
    if (!isDigit(c)) return byId(a, b);
    nb = nb * 10 + (c - 48);
  }
  return na === nb ? byId(a, b) : na < nb ? -1 : 1;
}

/** An object with the lower-cased class name it sorts by. */
interface Keyed {
  label: string;
  object: FrameObject;
}

/** `objects` in order; objects equal in the key are in ascending id order whichever way the key goes. */
export function sortObjects(
  objects: readonly FrameObject[],
  { key, descending }: Sort,
): FrameObject[] {
  const flip = descending ? -1 : 1;
  if (key === "class") {
    const rows: Keyed[] = objects.map((object) => ({
      label: object.className.toLowerCase(),
      object,
    }));
    rows.sort((a, b) =>
      a.label < b.label ? -flip : a.label > b.label ? flip : compareIds(a.object.id, b.object.id),
    );
    return rows.map((row) => row.object);
  }
  const out = [...objects];
  if (key === "id") {
    out.sort((a, b) => compareIds(a.id, b.id) * flip);
  } else if (key === "score") {
    out.sort((a, b) => {
      const ka = a.score ?? -Infinity;
      const kb = b.score ?? -Infinity;
      return ka < kb ? -flip : ka > kb ? flip : compareIds(a.id, b.id);
    });
  } else if (key === "confidence") {
    out.sort((a, b) => {
      const ka = a.confidence ?? -Infinity;
      const kb = b.confidence ?? -Infinity;
      return ka < kb ? -flip : ka > kb ? flip : compareIds(a.id, b.id);
    });
  } else if (key === "motion") {
    out.sort((a, b) =>
      a.motion < b.motion ? -flip : a.motion > b.motion ? flip : compareIds(a.id, b.id),
    );
  } else {
    out.sort((a, b) => (a.id < b.id ? -flip : a.id > b.id ? flip : 0));
  }
  return out;
}
