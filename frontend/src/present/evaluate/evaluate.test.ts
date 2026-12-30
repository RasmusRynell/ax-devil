// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
import { compileCatalogDocument } from "../catalog/compile";
import type { CompiledCatalog } from "../catalog/types";
import { RowSet, filterRows } from "../filter/filter";
import { fullSample } from "../fixtures";
import { codePointString } from "../expr/codePoints";
import { MarkBuffer, Rec, RUN_WORDS, WORDS } from "../marks/buffer";
import { EvalReport, evaluate } from "./evaluate";

function compile(layers: unknown[]): CompiledCatalog {
  const result = compileCatalogDocument({
    schema: 4,
    name: "t",
    description: "t",
    layers,
  });
  if (!result.ok)
    throw new Error(result.diagnostics.map((d) => `${d.pointer}: ${d.message}`).join("; "));
  return result.catalog;
}

function run(
  catalog: CompiledCatalog,
  sample: ReturnType<typeof fullSample>,
  marks = new MarkBuffer(),
) {
  const set = filterRows(
    sample,
    null,
    { enabled: new Uint32Array(sample.maskWords), options: 0 },
    new RowSet(),
  );
  const report = new EvalReport();
  evaluate(sample, set, catalog, { hidden: 0, theme: null }, marks, report);
  return { marks, report };
}

function texts(marks: MarkBuffer, at: number): string[] {
  return Array.from({ length: marks.words[at + Rec.B] }, (_, i) => {
    const run = (marks.words[at + Rec.A] + i) * RUN_WORDS;
    const start = marks.runs[run];
    return codePointString(marks.cps.data, start, start + marks.runs[run + 1]);
  });
}

const place = [{ at: "top-left", anchor: "bottom-left" }];

describe("evaluate", () => {
  it("leaves out every mark of a row with a failing mark, in every layer, and only that row", () => {
    // The text mark needs a colour that only some rows have; the box in the layer before it does not.
    const catalog = compile([
      { marks: [{ mark: "box", stroke: "#ffffff", width: "1px" }] },
      { marks: [{ mark: "text", text: "id", color: "top(attr.tint)", size: "10px", place }] },
    ]);
    const tint = [{ rgba: 0xff0000ff, score: 1 }];
    const sample = fullSample([
      { id: "a", box: [0.125, 0.25, 0.375, 0.5], attrs: { tint } },
      { id: "bbbb", box: [0.5, 0.5, 0.75, 0.75], attrs: { tint: [] } },
      { id: "cc", box: [0.625, 0.125, 0.875, 0.25], attrs: { tint } },
    ]);
    const { marks, report } = run(catalog, sample);
    expect(report.total()).toBe(1);
    // Rows a and cc survive in order, each with its own box and its own text.
    const kept = Array.from({ length: marks.count }, (_, i) => {
      const at = i * WORDS;
      return {
        row: marks.words[at + Rec.Row],
        box: Array.from(marks.f32.subarray(at + Rec.Geometry, at + Rec.Geometry + 4)),
        text: marks.words[at + Rec.Spec] === 0 ? null : texts(marks, at)[0],
      };
    });
    expect(kept).toEqual([
      { row: 0, box: [0.125, 0.25, 0.375, 0.5], text: null },
      { row: 2, box: [0.625, 0.125, 0.875, 0.25], text: null },
      { row: 0, box: [0.125, 0.25, 0.375, 0.5], text: "a" },
      { row: 2, box: [0.625, 0.125, 0.875, 0.25], text: "cc" },
    ]);
  });

  it("drops a label with no visible run silently and skips a null run", () => {
    const catalog = compile([
      {
        marks: [
          {
            mark: "label",
            size: "10px",
            runs: [
              { text: "fixed(score, 2)", color: "#ffffff" },
              { text: "fixed(confidence, 2)", color: "#ffffff" },
            ],
            place,
          },
        ],
      },
    ]);
    const sample = fullSample([
      { id: "a", score: 0.5, confidence: 0.25 },
      { id: "b", score: 0.5 },
      { id: "c" },
    ]);
    const { marks, report } = run(catalog, sample);
    expect(Array.from({ length: marks.count }, (_, i) => texts(marks, i * WORDS))).toEqual([
      ["0.50", "0.25"],
      ["0.50"],
    ]);
    expect(report.total()).toBe(0);
  });

  it("keeps only the current sample's labels as the buffer grows and is reused", () => {
    const marks = [{ mark: "text", text: "id", color: "#ffffff", size: "10px", place }];
    const catalog = compile([{ marks }]);
    const buffer = new MarkBuffer();
    for (const count of [3, 500, 2]) {
      const rows = Array.from({ length: count }, (_, i) => ({ id: `${count}-${i}` }));
      run(catalog, fullSample(rows), buffer);
      expect(Array.from({ length: buffer.count }, (_, i) => texts(buffer, i * WORDS)[0])).toEqual(
        rows.map(({ id }) => id),
      );
    }
  });
});
