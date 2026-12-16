import { describe, expect, it } from "vite-plus/test";
import { sortObjects, type FrameObject } from "./objects";

describe("sortObjects", () => {
  it("matches Intl.Collator numeric ordering on ASCII suffixes, mixed Unicode digits and >15-digit ids", () => {
    const raw = [
      "track-100",
      "track-10",
      "track-2",
      "track-1",
      "track-01",
      "a2",
      "A1",
      "a2\u0663",
      "a10",
      "\u06622",
      "\u066201",
      "a\u06632",
      "a\u066310",
      "a2b",
      "a10b",
      "10000000000000002",
      "10000000000000001",
    ];
    const items: FrameObject[] = raw.map((id) => ({
      id,
      className: "car",
      motion: "",
      score: 0.5,
      confidence: null,
    }));
    const collator = new Intl.Collator(undefined, { numeric: true }).compare;
    const expected = [...raw].sort(collator);
    expect(sortObjects(items, { key: "id", descending: false }).map((o) => o.id)).toEqual(expected);
    expect(sortObjects(items, { key: "class", descending: false }).map((o) => o.id)).toEqual(
      expected,
    );
    expect(sortObjects(items, { key: "first_seen", descending: false }).map((o) => o.id)).toEqual(
      [...raw].sort(),
    );
  });
});
