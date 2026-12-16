import type { MarkBuffer } from "../marks/buffer";
import { Flag, RUN_WORDS, Rec } from "../marks/buffer";
import { Kind, Len, type MarkPlan, type Program } from "../marks/plan";
import { LabelBox } from "../text/labelBox";
import { INK, type RunCache, runCacheOf } from "../text/runCache";
import type { FontHandle, TextSource } from "../text/source";
import type { Resolver } from "./resolver";
import type { LayoutView, PrimitiveSink } from "./sink";

/** A bar's length and thickness in font sizes, and the opacity of its unfilled track. */
const BAR_LENGTH = 2.5;
const BAR_THICKNESS = 0.3;
const BAR_TRACK_ALPHA = 70;
/** Bars are never thinner than this many target pixels. */
const BAR_MIN = 2;
/** How far past the image edge a label may reach and still count as inside it. */
const EDGE = 1e-4;

/** A font size in device pixels, snapped to halves so sizes that follow object sizes share a few fonts. */
export function devicePixels(size: number, dpr: number): number {
  return Math.max(0.5, Math.round(size * dpr * 2) / 2);
}

function lengthsWork(
  size: number,
  padX: number,
  padY: number,
  gap: number,
  radius: number,
): boolean {
  return size > 0 && size < Infinity && padX >= 0 && padY >= 0 && gap >= 0 && radius >= 0;
}

/** Lays out the texts and labels of a lane: measures their runs, picks a placement and writes background, bars and glyphs. */
export class Labels {
  private readonly cache: RunCache;
  private readonly box = new LabelBox();
  private fontPx = new Float64Array(0);
  private fonts: (FontHandle | undefined)[] = [];
  private fontIds = new Int32Array(0);
  /** The cache epoch the fonts and their ids were made in. */
  private epoch = -1;
  private program: Program | null = null;
  /** Per run of the label being laid out: its font and its entry in the run cache. */
  private runFont: FontHandle[] = [];
  private runEntry = new Uint32Array(16);

  constructor(
    private readonly text: TextSource,
    private readonly sizes: Resolver,
  ) {
    this.cache = runCacheOf(text);
  }

  private reset(marks: number): void {
    this.fontPx = new Float64Array(marks * 4);
    this.fontIds = new Int32Array(marks * 4);
    this.fonts = Array.from({ length: marks * 4 }, (): FontHandle | undefined => undefined);
  }

  /** Start a layout pass of `program`: its fonts are looked up again when the catalog changed or the run cache was emptied. */
  begin(program: Program): void {
    this.cache.begin(this.text);
    if (program !== this.program || this.epoch !== this.cache.epoch) {
      this.reset(program.marks.length);
      this.program = program;
      this.epoch = this.cache.epoch;
    }
  }

  /**
   * How far the label or text of `record` can reach beyond its reference rect, from what is known before measuring:
   * no glyph is wider than two font sizes and a line is no longer than its code points, so a box is no larger than
   * that in either direction, plus padding, gaps, bars, the placement offsets and a few pixels of rounding.
   */
  reach(plan: MarkPlan, marks: MarkBuffer, record: number, dpr: number): number {
    const { sizes } = this;
    const first = marks.words[record * 12 + Rec.A];
    const count = marks.words[record * 12 + Rec.B];
    let units = 2;
    for (let k = first; k < first + count; k++)
      units += Number.isNaN(marks.runBars[k]) ? 2 * marks.runs[k * RUN_WORDS + 1] : BAR_LENGTH;
    const size = Math.max(sizes.of(plan, Len.Size), 0.5 / dpr);
    let place = 0;
    for (let i = 0; i < plan.place.length; i++)
      place = Math.max(
        place,
        Math.abs(sizes.ofPlace(plan, i, 0)) + Math.abs(sizes.ofPlace(plan, i, 1)),
      );
    return (
      units * size +
      2 * (sizes.of(plan, Len.PadX) + sizes.of(plan, Len.PadY)) +
      count * sizes.of(plan, Len.Gap) +
      place +
      BAR_MIN +
      2
    );
  }

  /** Forget the runs measured so far; the next pass measures them again. */
  discardRuns(): void {
    this.cache.discard();
  }

  private fontFor(plan: MarkPlan, weight: number, pixels: number): FontHandle {
    const slot = plan.index * 4 + weight;
    let font = this.fonts[slot];
    if (font === undefined || this.fontPx[slot] !== pixels) {
      font = this.text.font(plan.family, pixels, weight);
      this.fonts[slot] = font;
      this.fontIds[slot] = this.cache.fontId(font);
      this.fontPx[slot] = pixels;
    }
    return font;
  }

  /** Whether the lengths of a text or label work; `draw` fails with the same ones. */
  usable(plan: MarkPlan): boolean {
    const { sizes } = this;
    return lengthsWork(
      sizes.of(plan, Len.Size),
      sizes.of(plan, Len.PadX),
      sizes.of(plan, Len.PadY),
      sizes.of(plan, Len.Gap),
      sizes.of(plan, Len.Radius),
    );
  }

  /**
   * Lay out the text or label of the current record in its reference rect.
   * False when its lengths do not work. A label with nothing to show, or no candidate placement, draws nothing.
   */
  draw(
    plan: MarkPlan,
    marks: MarkBuffer,
    record: number,
    view: LayoutView,
    sink: PrimitiveSink,
  ): boolean {
    const { sizes, box, cache } = this;
    const words = marks.words;
    const base = record * 12;
    const plain = plan.kind === Kind.Text;
    // Without a background the box is the ink and the origin alone; texts have none.
    const inkOnly = plan.background === null;
    const size = sizes.of(plan, Len.Size);
    const padX = sizes.of(plan, Len.PadX);
    const padY = sizes.of(plan, Len.PadY);
    const gap = sizes.of(plan, Len.Gap);
    const radius = sizes.of(plan, Len.Radius);
    if (!lengthsWork(size, padX, padY, gap, radius)) return false;
    const { dpr } = view;
    const pixels = devicePixels(size, dpr);
    const first = words[base + Rec.A];
    const count = words[base + Rec.B];
    const runs = marks.runs;
    const runBars = marks.runBars;
    box.clear();
    if (this.runEntry.length < count) this.runEntry = new Uint32Array(count * 2);
    let hasBars = false;
    for (let k = 0; k < count; k++) {
      const at = (first + k) * RUN_WORDS;
      const weight = runs[at + 3];
      const font = this.fontFor(plan, weight, pixels);
      this.runFont[k] = font;
      const { ascent, descent, capHeight } = font.metrics;
      if (Number.isNaN(runBars[first + k])) {
        const entry = cache.run(
          this.text,
          font,
          this.fontIds[plan.index * 4 + weight],
          marks.cps,
          runs[at],
          runs[at] + runs[at + 1],
        );
        this.runEntry[k] = entry;
        const ink = cache.ink;
        const iBase = entry * INK;
        box.add(
          true,
          ink[iBase + 4] / dpr,
          ink[iBase] / dpr,
          ink[iBase + 1] / dpr,
          ink[iBase + 2] / dpr,
          ink[iBase + 3] / dpr,
          ascent / dpr,
          descent / dpr,
        );
      } else {
        hasBars = true;
        const middle = -capHeight / dpr / 2;
        const half = Math.max(BAR_MIN, size * BAR_THICKNESS) / 2;
        box.add(
          true,
          size * BAR_LENGTH,
          0,
          middle - half,
          size * BAR_LENGTH,
          middle + half,
          ascent / dpr,
          descent / dpr,
        );
      }
    }
    if (!box.size(padX, padY, gap, dpr, inkOnly)) return true;
    if (!this.choose(plan, marks, base, view)) return true;
    const placed = plan.place[this.chosen];
    if (plain) sink.text(record, this.x, this.y, placed, size);
    else sink.label(record, this.x, this.y, placed, size, padX, padY, radius, gap);
    this.emit(marks, base, first, count, size, radius, dpr, plain, hasBars, sink);
    return true;
  }

  /** The placement point of the chosen candidate. */
  private x = 0;
  private y = 0;
  private chosen = 0;

  /**
   * The first candidate whose box stays inside the image on every side where it puts the box outside the reference
   * rect, else the last candidate. Leaves the box placed there. False when no candidate applies.
   */
  private choose(plan: MarkPlan, marks: MarkBuffer, base: number, view: LayoutView): boolean {
    const mask = (marks.words[base + Rec.Flags] >>> 8) & 0xff;
    let last = -1;
    for (let i = 0; i < plan.place.length; i++) {
      if ((mask & (1 << i)) === 0) continue;
      last = i;
      if (this.tryPlace(plan, i, view) && this.fits(plan, i, view)) return true;
    }
    if (last < 0) return false;
    return this.tryPlace(plan, last, view);
  }

  private tryPlace(plan: MarkPlan, i: number, view: LayoutView): boolean {
    const { l, t, r, b } = this.sizes;
    const entry = plan.place[i];
    const dx = this.sizes.ofPlace(plan, i, 0);
    const dy = this.sizes.ofPlace(plan, i, 1);
    this.x = l + entry.atX * (r - l) + dx;
    this.y = t + entry.atY * (b - t) + dy;
    this.chosen = i;
    return this.box.place(this.x, this.y, entry.anchorX, entry.anchorY, view.dpr, entry.baseline);
  }

  /** Whether candidate `i`, already placed, stays inside the image on the axes where it lies outside its reference rect. */
  private fits(plan: MarkPlan, i: number, view: LayoutView): boolean {
    const entry = plan.place[i];
    const { box } = this;
    if (entry.atX === 0 && entry.anchorX === 1 && box.x < -EDGE) return false;
    if (entry.atX === 1 && entry.anchorX === 0 && box.x + box.width > view.width + EDGE)
      return false;
    // A baseline candidate puts the box above its point, like an anchor at the bottom.
    if (entry.atY === 0 && (entry.anchorY === 1 || entry.baseline) && box.y < -EDGE) return false;
    if (entry.atY === 1 && entry.anchorY === 0 && box.y + box.height > view.height + EDGE)
      return false;
    return true;
  }

  private emit(
    marks: MarkBuffer,
    base: number,
    first: number,
    count: number,
    size: number,
    radius: number,
    dpr: number,
    plain: boolean,
    hasBars: boolean,
    sink: PrimitiveSink,
  ): void {
    const { box, cache, runEntry } = this;
    const flags = marks.words[base + Rec.Flags];
    const background = marks.words[base + Rec.Fill];
    if (!plain && (flags & Flag.Fill) !== 0 && (background & 0xff) > 0)
      sink.rect(
        box.x,
        box.y,
        box.width,
        box.height,
        Math.min(radius, Math.min(box.width, box.height) / 2),
        background,
      );
    const runs = marks.runs;
    const runBars = marks.runBars;
    const innerX = box.innerX;
    const originY = Math.round(box.baseline * dpr);
    if (hasBars) {
      const thickness = Math.max(BAR_MIN, size * BAR_THICKNESS);
      const length = size * BAR_LENGTH;
      for (let k = 0; k < count; k++) {
        const bar = runBars[first + k];
        if (Number.isNaN(bar)) continue;
        const color = runs[(first + k) * RUN_WORDS + 2];
        const left = innerX + box.offset(k);
        const top = box.baseline - this.runFont[k].metrics.capHeight / dpr / 2 - thickness / 2;
        const track = (color & 0xffff_ff00) | Math.round((BAR_TRACK_ALPHA * (color & 0xff)) / 255);
        sink.rect(left, top, length, thickness, thickness / 2, track >>> 0);
        if (bar > 0)
          sink.rect(left, top, Math.max(thickness, length * bar), thickness, thickness / 2, color);
      }
    }
    for (let k = 0; k < count; k++) {
      if (hasBars && !Number.isNaN(runBars[first + k])) continue;
      const color = runs[(first + k) * RUN_WORDS + 2];
      const originX = Math.round((innerX + box.offset(k)) * dpr);
      sink.glyphs(cache, runEntry[k], originX, originY, dpr, color);
    }
  }
}
