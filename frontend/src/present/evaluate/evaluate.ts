import { type CompiledCatalog, computeVars, themeIndex } from "../catalog/types";
import type { SampleView } from "../columns";
import type { RowSet } from "../filter/filter";
import { type MarkBuffer, RELATION_BIT, RowFaults } from "../marks/buffer";
import { type LayerPlan, programOf } from "../marks/plan";
import { MarkWriter } from "./write";

/** What an evaluation left out, for the lane's warnings. Nothing here is ever thrown. */
export class EvalReport {
  /**
   * Per mark (`MarkSpec.index`): rows left out because a field the mark needs was null or its lengths did not work.
   * A row is counted once, against its first failing mark.
   */
  skipped = new Uint32Array(0);
  /** Attribute columns the sample has in another kind than the catalog reads them in, read as null. */
  mismatched = 0;

  /** Zero the counters for a catalog of `marks` marks, keeping the memory. */
  clear(marks: number): void {
    if (this.skipped.length < marks)
      this.skipped = new Uint32Array(Math.max(marks, this.skipped.length * 2));
    else this.skipped.fill(0);
    this.mismatched = 0;
  }

  /** Marks skipped over all rows. */
  total(): number {
    let sum = 0;
    for (const count of this.skipped) sum += count;
    return sum;
  }
}

/** What a lane chooses that evaluation needs. */
export interface EvalStyle {
  /** Bit i set hides the layers of `FEATURES[i]`. */
  readonly hidden: number;
  /** A theme of the catalog, or null for its own defaults. */
  readonly theme: string | null;
}

const writer = new MarkWriter();
const faults = new RowFaults();

function writeLayerRows(
  layer: LayerPlan,
  items: Uint32Array,
  count: number,
  isRelation: boolean,
  report: EvalReport,
): void {
  for (let i = 0; i < count; i++) {
    const item = items[i];
    const faultKey = isRelation ? (item | RELATION_BIT) >>> 0 : item;
    if (faults.failed(faultKey)) continue;
    if (layer.when !== null && layer.when.fn(item) !== 1) continue;
    for (const mark of layer.marks) {
      if (writer.write(mark, item, isRelation)) continue;
      if (faults.fail(faultKey)) report.skipped[mark.index]++;
      break;
    }
  }
}

/**
 * Evaluate `catalog` over the kept rows of `sample` into `out`, layer after layer, rows in sample order within a layer.
 * A mark whose needed field is null, or whose lengths do not work, fails its row: every mark that entity row (or
 * relation) has in every shown layer is left out, and the row is counted once in `report` against the first failing
 * mark. Other rows are unaffected. Nothing is allocated per row: the variables of every row are computed once into
 * the catalog's registers, and the marks are written into `out`'s typed arrays.
 */
export function evaluate(
  sample: SampleView,
  rows: RowSet,
  catalog: CompiledCatalog,
  style: EvalStyle,
  out: MarkBuffer,
  report: EvalReport,
): void {
  const program = programOf(catalog);
  out.clear();
  report.clear(program.marks.length);
  catalog.ctx.bind(sample);
  report.mismatched = catalog.ctx.mismatched;
  writer.start(sample, out);
  faults.clear();
  const theme = themeIndex(catalog, style.theme);
  const kept = rows.rows;
  for (let i = 0; i < rows.count; i++) computeVars(catalog, kept[i], theme);
  for (const layer of program.layers) {
    if (!layer.never && (style.hidden & layer.featureBit) === 0) {
      if (layer.relations) writeLayerRows(layer, rows.relations, rows.relationCount, true, report);
      else writeLayerRows(layer, kept, rows.count, false, report);
    }
    out.endLayer(layer.index);
  }
  if (faults.any) out.compact(faults);
}
