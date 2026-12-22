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
  const key = (sample: SampleView, row: number) => {
    if (options.match === "id") return sample.strings.string(sample.entityId[row]);
    return options.boxes && options.minimumOverlap === 100 ? sample.box[row * 4] : 0;
  };
  const buckets = new Map<string | number, number[]>();
  for (let j = 0; j < b.rows; j++) {
    const id = key(b, j);
    const rows = buckets.get(id);
    if (rows) rows.push(j);
    else buckets.set(id, [j]);
  }

  // Find an augmenting path: a duplicate ID or overlapping box may need to give up
  // its first choice so both rows can match. Keep only the search tree, not all pairs.
  const owner = new Int32Array(b.rows).fill(-1);
  const partner = new Int32Array(a.rows).fill(-1);
  const visited = new Int32Array(b.rows).fill(-1);
  const parent = new Int32Array(b.rows);
  for (let start = 0; start < a.rows; start++) {
    const rows = buckets.get(key(a, start));
    if (!rows) continue;
    const queue = [start];
    for (let at = 0; at < queue.length; at++) {
      const i = queue[at];
      let best = -1;
      let score = -1;
      for (const j of rows) {
        if (visited[j] === start) continue;
        const iou = overlap(a.box, i, b.box, j);
        if ((options.match === "spatial" && iou < 0.5) || !same(i, j, iou)) continue;
        visited[j] = start;
        parent[j] = i;
        if (owner[j] >= 0) queue.push(owner[j]);
        else if (iou > score) {
          best = j;
          score = iou;
          if (iou === 1) break;
        }
      }
      if (best < 0) continue;
      right[best] = left[start] = 1;
      while (best >= 0) {
        const row = parent[best];
        owner[best] = row;
        const previous = partner[row];
        partner[row] = best;
        best = previous;
      }
      break;
    }
  }
  return { left, right };
}
