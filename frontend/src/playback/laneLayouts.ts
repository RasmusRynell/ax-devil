/** The lanes' presentation on one glyph atlas: each lane's marks laid out for its cell, remembered from frame to frame. */

import type { LaneDrawing } from "../overlay/painter";
import {
  crc32,
  fixed,
  LanePresenter,
  pick,
  type LayoutView,
  type Region,
  type SampleView,
  type TextSource,
} from "../present";
import type { LaneFrame } from "../lanes/contract";
import { uiZoom } from "./uiZoom";

/** A lane to lay out: what it draws (`undefined`: nothing) and the displayed picture's size in CSS pixels. */
export type PlacedLane = {
  lane: number;
  frame: LaneFrame | undefined;
  view: { width: number; height: number; dpr: number };
  /** The part of the picture on screen, in the picture's CSS pixels, when zoom pushes the rest out of view. */
  visible?: Region | null;
};

/** A row of a lane's sample. */
export type FoundRow = { columns: SampleView; row: number };

const encoder = new TextEncoder();

/** The class of an object that has no classification. */
const UNKNOWN_CLASS = "unknown";

/** How many colours a category dot picks from. */
const CATEGORY_COLORS = 8;

/**
 * One character as Unicode full case folding (the reference's `casefold`) has it. JavaScript has no `casefold`, but a
 * character's upper case, then its lower case, folds it as the standard does but for three families, which are
 * written out: `ẞ` is `ss` (it would stay `ß`), the dotless `ı` stays (it would become `i`), and Cherokee folds to
 * its capitals (it would fold to small letters).
 */
function foldChar(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (code === 0x1e9e) return "ss";
  if (code === 0x131 || (code >= 0x13a0 && code <= 0x13f5)) return char;
  if (code >= 0xab70 && code <= 0xabbf) return String.fromCodePoint(code - 0xab70 + 0x13a0);
  if (code >= 0x13f8 && code <= 0x13fd) return String.fromCodePoint(code - 8);
  return char.toUpperCase().toLowerCase();
}

/** The colour index of category `name`, from its case-folded name, which is the same in every session. */
export function categoryIndex(name: string): number {
  const folded = Array.from(name, foldChar).join("");
  return crc32(encoder.encode(folded)) % CATEGORY_COLORS;
}

/**
 * What the hover chip says of a row: `"<id> <class>"`, `"score S · confidence C · speed V"` leaving out what is
 * missing (score and confidence to two decimals, speed to one, ties rounded to even as the reference prints), and the
 * dot's colour, which the class names (whatever its case) the same in every session.
 */
export function describeRow(
  columns: SampleView,
  row: number,
): { entity: string; label: string; detail: string; category: number } {
  const { strings } = columns;
  const entity = strings.string(columns.entityId[row]);
  const classId = columns.classId[row];
  const className = classId < 0 ? UNKNOWN_CLASS : strings.string(classId);
  const detail: string[] = [];
  const { score, confidence, speed } = columns;
  if (!Number.isNaN(score[row])) detail.push(`score ${fixed(score[row], 2)}`);
  if (!Number.isNaN(confidence[row])) detail.push(`confidence ${fixed(confidence[row], 2)}`);
  if (!Number.isNaN(speed[row])) detail.push(`speed ${fixed(speed[row], 1)}`);
  return {
    entity,
    label: `${entity} ${className}`,
    detail: detail.join(" · "),
    category: categoryIndex(className),
  };
}

export class LaneLayouts {
  readonly #text: TextSource;
  readonly #presenters: LanePresenter[] = [];
  #active = 0;
  /** How each lane was last laid out. */
  readonly #views: LayoutView[] = [];
  /** The row of the last entity looked up in a lane, valid while the lane's rows are as they were. */
  readonly #found = new Map<
    number,
    { evaluations: number; columns: SampleView; entity: string; row: number }
  >();

  constructor(text: TextSource) {
    this.#text = text;
  }

  /** Forgets the lanes from `count` on. */
  keep(count: number): void {
    this.#presenters.length = Math.min(this.#presenters.length, count);
    this.#views.length = Math.min(this.#views.length, count);
    for (const lane of this.#found.keys()) if (lane >= count) this.#found.delete(lane);
  }

  /**
   * What each placed lane draws, in the order given. A lane whose frame, style and size are as before costs nothing. If a
   * lane filled the atlas page and started a new one, the lanes laid out before it hold glyphs of the old page and are
   * laid out again on the new one, leaving out what does not fit. Lengths in px do not follow the page zoom, which is
   * read afresh each time.
   */
  layOut(placed: readonly PlacedLane[]): (LaneDrawing | undefined)[] {
    const zoom = uiZoom();
    const text = this.#text;
    const generation = text.generation;
    let active = 0;
    const drawings = placed.map((lane) => {
      if (lane.frame) active++;
      return this.#present(lane, zoom);
    });
    // A changed layout retries dropped glyphs itself. A lane disappearing can free room
    // without changing any surviving layout, so retry once on a smaller set too.
    if (active < this.#active && text.overflowed && text.generation === generation) text.reset();
    this.#active = active;
    if (text.generation === generation) return drawings;
    text.dropOverflow = true;
    try {
      return placed.map((lane) => this.#present(lane, zoom));
    } finally {
      text.dropOverflow = false;
    }
  }

  /** The row of the lane's last sample under the point, given as fractions of its picture; the smallest box wins. */
  pick(lane: number, x: number, y: number): FoundRow | null {
    const presenter = this.#presenters[lane];
    const view = this.#views[lane];
    const columns = presenter?.sample;
    if (!columns || !view) return null;
    const row = pick(columns, presenter.rows, view, x * view.width, y * view.height);
    return row < 0 ? null : { columns, row };
  }

  /** The row of the lane's last sample that holds the entity, among the rows it kept. */
  find(lane: number, entity: string): FoundRow | null {
    const presenter = this.#presenters[lane];
    const columns = presenter?.sample;
    if (!columns) return null;
    const held = this.#found.get(lane);
    if (held?.evaluations === presenter.evaluations && held.entity === entity)
      return held.row < 0 ? null : { columns, row: held.row };
    const bytes = encoder.encode(entity);
    const { rows } = presenter;
    let row = -1;
    for (let i = 0; i < rows.count && row < 0; i++)
      if (columns.strings.equals(columns.entityId[rows.rows[i]], bytes)) row = rows.rows[i];
    this.#found.set(lane, { evaluations: presenter.evaluations, columns, entity, row });
    return row < 0 ? null : { columns, row };
  }

  #present({ lane, frame, view, visible }: PlacedLane, zoom: number): LaneDrawing | undefined {
    if (!frame) return undefined;
    const presenter = (this.#presenters[lane] ??= new LanePresenter(this.#text));
    const layout = { ...view, zoom, visible };
    this.#views[lane] = layout;
    const quads = presenter.present(
      {
        catalog: frame.catalog,
        sample: frame.columns,
        style: { hidden: frame.hidden, theme: frame.theme },
        mask: frame.classMask,
        filter: frame.filter,
        unchanged: frame.unchanged,
      },
      layout,
    );
    return { lane, quads, version: presenter.layouts, view, opacity: frame.opacity };
  }
}
