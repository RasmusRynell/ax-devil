/**
 * Reads a Sample Item: one Scene sample as typed columns, viewed over the received bytes without copying.
 *
 * `crates/scene/src/serial/columns.rs` and this file are the single source of truth for the layout: change both
 * together and bump the version. The encoder's module documentation describes every section, the string table, the
 * attribute columns and the class mask.
 *
 * Strings are stored once each in three regions: the motion states, then the vocabulary of classes and attributes,
 * then entity ids. A catalog literal therefore has one id whichever field it is compared with.
 *
 * Missing values: NaN in float columns, -1 in id columns (the encoder's `u32::MAX` read as `Int32Array`), 2 in a
 * boolean attribute. The item does not carry its source, data revision or sample index; the envelope around it does.
 */

import type { CodePoints } from "./expr/codePoints";

/** Why bytes are not a Sample Item this build reads. The item is dropped and the lane reports a problem. */
export class SampleFormatError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SampleFormatError";
  }
}

/** The values of the `motion` column. */
export const Motion = { None: 0, Moving: 1, Stationary: 2, Unknown: 3 } as const;

/** The first strings of every item, in `Motion` order after none: the string id of motion value `m` is `m - 1`. */
export const MOTION_STATES = ["moving", "stationary", "unknown"] as const;

const encoder = new TextEncoder();
// A leading U+FEFF belongs to the string, including when it is part of an entity id.
const lenient = new TextDecoder("utf-8", { ignoreBOM: true });
const MOTION_STATE_BYTES = MOTION_STATES.map((name) => encoder.encode(name));

/** Validates RFC 3629 UTF-8 bytes without allocating a JS string (ASCII fast path for common entity/class tables). */
function isValidUtf8(bytes: Uint8Array): boolean {
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      i++;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len || (bytes[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b0 === 0xe0 && b1 < 0xa0) return false;
      if (b0 === 0xed && b1 >= 0xa0) return false;
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) return false;
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b0 === 0xf0 && b1 < 0x90) return false;
      if (b0 === 0xf4 && b1 > 0x8f) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** The CRC-32 (IEEE, as `crc32fast`) of `bytes`, unsigned. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The kinds of attribute column, as stored in the attribute index. */
export const AttrKind = { Bool: 0, Number: 1, String: 2, Colors: 3 } as const;
export type AttrKind = (typeof AttrKind)[keyof typeof AttrKind];

/** The cell of a boolean attribute column that has no value. */
export const BOOL_MISSING = 2;

/**
 * The strings of an item by id. Ids below `states` are the motion states, ids up to `vocab` the classes, attribute
 * names and values, colour names and relation kinds, the rest entity ids. Nothing here allocates except `string`.
 */
export class StringTable {
  readonly count: number;
  readonly states: number;
  readonly vocab: number;
  private readonly offsets: Uint32Array;
  private readonly data: Uint8Array;

  constructor(offsets: Uint32Array, data: Uint8Array, states: number, vocab: number) {
    this.count = offsets.length - 1;
    this.states = states;
    this.vocab = vocab;
    this.offsets = offsets;
    this.data = data;
  }

  /** Whether string `id` is exactly the UTF-8 `bytes`. */
  equals(id: number, bytes: Uint8Array): boolean {
    this.check(id);
    const start = this.offsets[id];
    if (this.offsets[id + 1] - start !== bytes.length) return false;
    for (let i = 0; i < bytes.length; i++) if (this.data[start + i] !== bytes[i]) return false;
    return true;
  }

  /** Append the code points of string `id` to `out`. Malformed UTF-8 becomes U+FFFD. */
  decode(id: number, out: CodePoints): void {
    this.check(id);
    const { data } = this;
    const end = this.offsets[id + 1];
    let i = this.offsets[id];
    while (i < end) {
      const lead = data[i++];
      let extra = 0;
      let point = lead;
      if (lead >= 0xf0) {
        extra = 3;
        point = lead & 0x07;
      } else if (lead >= 0xe0) {
        extra = 2;
        point = lead & 0x0f;
      } else if (lead >= 0xc0) {
        extra = 1;
        point = lead & 0x1f;
      } else if (lead >= 0x80) {
        point = 0xfffd;
      }
      for (; extra > 0; extra--) {
        const next = i < end ? data[i] : 0;
        if ((next & 0xc0) !== 0x80) {
          point = 0xfffd;
          break;
        }
        point = (point << 6) | (next & 0x3f);
        i++;
      }
      out.push(point);
    }
  }

  /** The CRC-32 (IEEE, as `crc32fast`) of the UTF-8 bytes of string `id`, unsigned. */
  crc32(id: number): number {
    this.check(id);
    return crc32(this.data.subarray(this.offsets[id], this.offsets[id + 1]));
  }

  /** String `id` as text. Allocates the string; the Objects list calls it per visible row each frame. */
  string(id: number): string {
    this.check(id);
    return lenient.decode(this.data.subarray(this.offsets[id], this.offsets[id + 1]));
  }

  private check(id: number): void {
    if (!(id >= 0 && id < this.count))
      throw new SampleFormatError(`string ${id} is not in the item`);
  }
}

/** One attribute of the primary classification for one kind: a cell per row, in the field the kind names. */
export interface AttrColumn {
  /** String id of the attribute name. */
  readonly name: number;
  readonly kind: AttrKind;
  /** 0 or 1, `BOOL_MISSING` when the row has no value. */
  readonly bool?: Uint8Array;
  /** NaN when the row has no value. */
  readonly number?: Float64Array;
  /** String id, -1 when the row has no value. */
  readonly id?: Int32Array;
  /** First colour and colour count per row; first is -1 when the row has no value, an empty list has count 0. */
  readonly span?: Int32Array;
}

/** The columns of one sample. Row `i` is the `i`-th entity of the Scene that has an observation. */
export interface SampleView {
  readonly rows: number;
  readonly relationCount: number;
  readonly entityId: Int32Array;
  /** Left, top, right, bottom per row, as the Scene stores them (normalised to the frame); a polygon's bounds. */
  readonly box: Float32Array;
  /** First point and point count per row into `polyPoints`; a count of 0 is a box. */
  readonly polyIndex: Uint32Array;
  /** x, y pairs. */
  readonly polyPoints: Float32Array;
  /** `Motion` values. */
  readonly motion: Uint8Array;
  /** vx, vy per row; NaN when unknown. */
  readonly velocity: Float32Array;
  /** The world velocity's speed per row; NaN when unknown. */
  readonly speed: Float64Array;
  /** String id of the primary classification's type, -1 for none. */
  readonly classId: Int32Array;
  readonly score: Float64Array;
  readonly confidence: Float64Array;
  /** Words per row of `classMask`: one per 32 filter options of the lane's policy. */
  readonly maskWords: number;
  /** `maskWords` words per row; bit `i % 32` of word `i / 32` is set when filter option `i` selects the entity. */
  readonly classMask: Uint32Array;
  readonly attrs: readonly AttrColumn[];
  readonly colors: {
    /** 0xRRGGBBAA, alpha 255. */
    readonly rgba: Uint32Array;
    /** NaN when the colour has no score. */
    readonly score: Float64Array;
    /** String id, -1 when the colour has no name. */
    readonly name: Int32Array;
  };
  readonly relKind: Int32Array;
  /** Row of the relation's source, -1 when the entity is not a row. */
  readonly relSource: Int32Array;
  readonly relTarget: Int32Array;
  readonly strings: StringTable;
}

const MAGIC = 0x4953_5841; // "AXSI"
const VERSION = 2;
const HEADER_WORDS = 12;
const SECTION_COUNT = 20;
const HEADER_BYTES = (HEADER_WORDS + SECTION_COUNT) * 4;

/** Positions in the header's offset table, in the encoder's `Section` order. */
const S = {
  entityId: 0,
  box: 1,
  polyIndex: 2,
  polyPoints: 3,
  motion: 4,
  velocity: 5,
  speed: 6,
  class: 7,
  score: 8,
  confidence: 9,
  classMask: 10,
  attrIndex: 11,
  colorRgba: 12,
  colorScore: 13,
  colorName: 14,
  relKind: 15,
  relSource: 16,
  relTarget: 17,
  stringOffsets: 18,
  stringBytes: 19,
} as const;

/** Bytes per cell of an attribute column of each kind, indexed by `AttrKind`. */
const ATTR_CELL_BYTES = [1, 8, 4, 8] as const;

/**
 * The columns of a Sample Item, as views of `buffer`. An item must start at a multiple of 8 to be viewed in place;
 * an unaligned `Uint8Array` is copied once.
 */
export function readSample(buffer: ArrayBuffer | Uint8Array): SampleView {
  let bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteOffset % 8 !== 0) bytes = bytes.slice();
  const { buffer: data, byteOffset: base, byteLength: length } = bytes;
  if (length < HEADER_BYTES) throw new SampleFormatError("the item is shorter than its header");
  const header = new DataView(data, base, HEADER_BYTES);
  const word = (index: number): number => header.getUint32(index * 4, true);
  if (word(0) !== MAGIC) throw new SampleFormatError("the bytes are not a sample item");
  if (word(1) !== VERSION)
    throw new SampleFormatError(`sample item version ${word(1)} is not read here`);
  if (length % 8 !== 0) throw new SampleFormatError("the item's length is not a multiple of 8");
  const [
    rows,
    relations,
    points,
    colors,
    attributes,
    maskWords,
    strings,
    states,
    vocab,
    stringBytes,
  ] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(word);

  /** The absolute byte offset of `size` bytes at `offset`: on a multiple of 8, from `from` to at most `limit`. */
  const place = (offset: number, size: number, from: number, limit: number): number => {
    if (offset % 8 !== 0 || offset < from || offset + size > limit)
      throw new SampleFormatError("a section lies outside its place in the item");
    return base + offset;
  };
  // The encoder writes the attribute columns, then the sections in header order, each from the end of the last. Any
  // other layout aliases bytes, and a scan of an alias costs more than the item is long.
  const sizes: Record<keyof typeof S, number> = {
    entityId: rows * 4,
    box: rows * 16,
    polyIndex: rows * 8,
    polyPoints: points * 8,
    motion: rows,
    velocity: rows * 8,
    speed: rows * 8,
    class: rows * 4,
    score: rows * 8,
    confidence: rows * 8,
    classMask: rows * maskWords * 4,
    attrIndex: attributes * 12,
    colorRgba: colors * 4,
    colorScore: colors * 8,
    colorName: colors * 4,
    relKind: relations * 4,
    relSource: relations * 4,
    relTarget: relations * 4,
    stringOffsets: (strings + 1) * 4,
    stringBytes,
  };
  let used = HEADER_BYTES;
  const starts = (Object.keys(S) as (keyof typeof S)[]).map((name) => {
    const offset = word(HEADER_WORDS + S[name]);
    const start = place(offset, sizes[name], used, length);
    used = offset + sizes[name];
    return start;
  });
  const at = (section: number): number => starts[section];

  const stringOffsets = new Uint32Array(data, at(S.stringOffsets), strings + 1);
  const stringData = new Uint8Array(data, at(S.stringBytes), stringBytes);
  if (
    stringOffsets[0] !== 0 ||
    stringOffsets[strings] !== stringBytes ||
    states !== MOTION_STATES.length ||
    states > vocab ||
    vocab > strings
  )
    throw new SampleFormatError("the string table is inconsistent");
  // An offset out of order or past the bytes would make a string decode far beyond the item.
  for (let i = 0; i < strings; i++)
    if (stringOffsets[i] > stringOffsets[i + 1])
      throw new SampleFormatError("the string offsets are not in order");
  if (!isValidUtf8(stringData)) throw new SampleFormatError("the string table is not UTF-8");
  const table = new StringTable(stringOffsets, stringData, states, vocab);
  for (let id = 0; id < MOTION_STATE_BYTES.length; id++) {
    if (!table.equals(id, MOTION_STATE_BYTES[id]))
      throw new SampleFormatError("the string table does not start with the motion states");
  }

  /** Throws unless every cell of `cells` is below `limit` and, when `missing` is false, not -1 (no value). */
  const refs = (cells: Int32Array, limit: number, what: string, missing = true): void => {
    for (const cell of cells)
      if (cell < (missing ? -1 : 0) || cell >= limit)
        throw new SampleFormatError(`${what} refers to ${cell}, which the item does not have`);
  };

  const index = new Uint32Array(data, at(S.attrIndex), attributes * 3);
  const attrs: AttrColumn[] = [];
  let columnsEnd = HEADER_BYTES;
  let colorsUsed = 0;
  for (let i = 0; i < attributes; i++) {
    const [name, kind, offset] = [index[i * 3], index[i * 3 + 1], index[i * 3 + 2]];
    if (kind > AttrKind.Colors)
      throw new SampleFormatError(`attribute kind ${kind} is not read here`);
    if (name >= strings) throw new SampleFormatError("an attribute name is not in the item");
    const size = rows * ATTR_CELL_BYTES[kind];
    const cells = place(offset, size, columnsEnd, word(HEADER_WORDS + S.entityId));
    columnsEnd = offset + size;
    const column: AttrColumn = {
      name,
      kind: kind as AttrKind,
      bool: kind === AttrKind.Bool ? new Uint8Array(data, cells, rows) : undefined,
      number: kind === AttrKind.Number ? new Float64Array(data, cells, rows) : undefined,
      id: kind === AttrKind.String ? new Int32Array(data, cells, rows) : undefined,
      span: kind === AttrKind.Colors ? new Int32Array(data, cells, rows * 2) : undefined,
    };
    if (column.id) refs(column.id, strings, "an attribute value");
    if (column.span) {
      // Each colour belongs to one list, so the lists of all columns together cannot hold more than there are.
      for (let row = 0; row < rows; row++) {
        const [first, count] = [column.span[row * 2], column.span[row * 2 + 1]];
        if (first === -1) continue;
        colorsUsed += count;
        if (first < 0 || count < 0 || first + count > colors || colorsUsed > colors)
          throw new SampleFormatError("a colour list lies outside the item's colours");
      }
    }
    attrs.push(column);
  }

  const polyIndex = new Uint32Array(data, at(S.polyIndex), rows * 2);
  // The outlines are stored one after the other, so what they hold in all cannot exceed the points.
  let pointsUsed = 0;
  for (let row = 0; row < rows; row++) {
    if (polyIndex[row * 2] !== pointsUsed)
      throw new SampleFormatError("the outlines are not stored in order");
    pointsUsed += polyIndex[row * 2 + 1];
    if (pointsUsed > points) throw new SampleFormatError("an outline reaches past the points");
  }

  const view: SampleView = {
    rows,
    relationCount: relations,
    entityId: new Int32Array(data, at(S.entityId), rows),
    box: new Float32Array(data, at(S.box), rows * 4),
    polyIndex,
    polyPoints: new Float32Array(data, at(S.polyPoints), points * 2),
    motion: new Uint8Array(data, at(S.motion), rows),
    velocity: new Float32Array(data, at(S.velocity), rows * 2),
    speed: new Float64Array(data, at(S.speed), rows),
    classId: new Int32Array(data, at(S.class), rows),
    score: new Float64Array(data, at(S.score), rows),
    confidence: new Float64Array(data, at(S.confidence), rows),
    maskWords,
    classMask: new Uint32Array(data, at(S.classMask), rows * maskWords),
    attrs,
    colors: {
      rgba: new Uint32Array(data, at(S.colorRgba), colors),
      score: new Float64Array(data, at(S.colorScore), colors),
      name: new Int32Array(data, at(S.colorName), colors),
    },
    relKind: new Int32Array(data, at(S.relKind), relations),
    relSource: new Int32Array(data, at(S.relSource), relations),
    relTarget: new Int32Array(data, at(S.relTarget), relations),
    strings: table,
  };
  refs(view.entityId, strings, "an entity id", false);
  refs(view.classId, strings, "a class");
  refs(view.colors.name, strings, "a colour name");
  refs(view.relKind, strings, "a relation kind", false);
  refs(view.relSource, rows, "a relation source");
  refs(view.relTarget, rows, "a relation target");
  return view;
}
