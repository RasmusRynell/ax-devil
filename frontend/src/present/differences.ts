import { BOOL_MISSING, type SampleView } from "./columns";

export interface DifferenceOptions {
  match: "spatial" | "id";
  boxes: boolean;
  minimumOverlap: number;
  classification: boolean;
  confidence: boolean;
  tolerance: number;
  attributes: string;
}

export const DEFAULT_DIFFERENCES: DifferenceOptions = {
  match: "spatial",
  boxes: true,
  minimumOverlap: 100,
  classification: true,
  confidence: false,
  tolerance: 0,
  attributes: "",
};

function overlap(a: Float32Array, i: number, b: Float32Array, j: number): number {
  const x = i * 4;
  const y = j * 4;
  if (a[x] === b[y] && a[x + 1] === b[y + 1] && a[x + 2] === b[y + 2] && a[x + 3] === b[y + 3])
    return 1;
  const w = Math.min(a[x + 2], b[y + 2]) - Math.max(a[x], b[y]);
  if (w <= 0) return 0;
  const h = Math.min(a[x + 3], b[y + 3]) - Math.max(a[x + 1], b[y + 1]);
  if (h <= 0) return 0;
  const area =
    (a[x + 2] - a[x]) * (a[x + 3] - a[x + 1]) + (b[y + 2] - b[y]) * (b[y + 3] - b[y + 1]);
  return (w * h) / (area - w * h);
}

function text(sample: SampleView, id: number) {
  return id < 0 ? null : sample.strings.string(id);
}

// String ids and colour spans are local to a sample. Compare their contents, not their offsets.
function attributeKeys(sample: SampleView, names: Set<string>) {
  const fields = sample.attrs
    .flatMap((column) => {
      const name = sample.strings.string(column.name);
      return names.has(name) ? [{ name, column }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.column.kind - b.column.kind);
  return Array.from({ length: sample.rows }, (_, row) => {
    const values: unknown[] = [];
    for (const { name, column } of fields) {
      if (column.bool && column.bool[row] !== BOOL_MISSING)
        values.push([name, "bool", column.bool[row]]);
      if (column.number && !Number.isNaN(column.number[row]))
        values.push([name, "number", column.number[row]]);
      if (column.id && column.id[row] >= 0)
        values.push([name, "string", text(sample, column.id[row])]);
      if (column.span) {
        const first = column.span[row * 2];
        if (first < 0) continue;
        const colors = sample.colors;
        values.push([
          name,
          "colors",
          Array.from({ length: column.span[row * 2 + 1] }, (_, k) => [
            colors.rgba[first + k],
            colors.score[first + k],
            text(sample, colors.name[first + k]),
          ]),
        ]);
      }
    }
    return JSON.stringify(values);
  });
}

/** One mask per sample: suppress only one-to-one matches that agree on every selected field. */
export function unchangedRows(a: SampleView, b: SampleView, options: DifferenceOptions) {
  const left = new Uint8Array(a.rows);
  const right = new Uint8Array(b.rows);
  const names = new Set(
    options.attributes
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const attrsA = names.size ? attributeKeys(a, names) : null;
  const attrsB = names.size ? attributeKeys(b, names) : null;
  const same = (i: number, j: number, iou: number) => {
    if (options.boxes && iou * 100 < options.minimumOverlap) return false;
    if (options.classification && text(a, a.classId[i]) !== text(b, b.classId[j])) return false;
    if (options.confidence) {
      const x = a.confidence[i],
        y = b.confidence[j];
      if (
        Number.isNaN(x) !== Number.isNaN(y) ||
        Math.abs(x - y) > options.tolerance + Number.EPSILON
      )
        return false;
    }
    return attrsA?.[i] === attrsB?.[j];
  };
  const spatial = options.match === "spatial";
  const tolerant = spatial && (!options.boxes || options.minimumOverlap < 100);
  const key = (sample: SampleView, row: number) =>
    spatial ? (tolerant ? 0 : sample.box[row * 4]) : sample.strings.string(sample.entityId[row]);
  const groups = new Map<string | number, number[]>();
  for (let j = 0; j < b.rows; j++) {
    const k = key(b, j);
    const rows = groups.get(k);
    if (rows) rows.push(j);
    else groups.set(k, [j]);
  }
  if (tolerant) groups.get(0)?.sort((x, y) => b.box[4 * x] - b.box[4 * y]);

  // Search for a free compatible row, rerouting earlier pairs when necessary. Generate
  // edges on demand: even a crowd of coincident boxes needs only linear storage.
  const owner = new Int32Array(b.rows).fill(-1);
  const mate = new Int32Array(a.rows).fill(-1);
  const via = new Int32Array(b.rows);
  const seen = new Int32Array(b.rows).fill(-1);
  const queue = new Int32Array(a.rows);
  let matched = 0;
  for (let root = 0; root < a.rows && matched < b.rows; root++) {
    const rows = groups.get(key(a, root));
    if (!rows) continue;
    queue[0] = root;
    let tail = 1;
    // Try unclaimed rows first, without expanding the alternating paths in a dense group.
    for (let head = -1; head < tail && tail <= rows.length; head++) {
      const i = head < 0 ? root : queue[head];
      let start = 0;
      const x = a.box[4 * i];
      const end = a.box[4 * i + 2];
      if (tolerant) {
        // At >= 50% IoU the other box cannot extend left by more than our width.
        let high = rows.length;
        while (start < high) {
          const mid = (start + high) >>> 1;
          if (b.box[4 * rows[mid]] < x - (end - x)) start = mid + 1;
          else high = mid;
        }
      }
      let free = -1;
      let best = -1;
      for (let k = start; k < rows.length; k++) {
        const j = rows[k];
        if (tolerant && b.box[4 * j] > end) break;
        if (seen[j] === root || (head < 0 && owner[j] !== -1)) continue;
        const iou = overlap(a.box, i, b.box, j);
        if ((spatial && iou < 0.5) || !same(i, j, iou)) continue;
        seen[j] = root;
        via[j] = i;
        if (owner[j] !== -1) queue[tail++] = owner[j];
        else if (iou > best) {
          free = j;
          best = iou;
          if (best === 1) break;
        }
      }
      if (free === -1) continue;
      left[root] = right[free] = 1;
      matched++;
      while (free !== -1) {
        const row = via[free];
        owner[free] = row;
        const previous = mate[row];
        mate[row] = free;
        free = previous;
      }
      break;
    }
  }
  return { left, right };
}
