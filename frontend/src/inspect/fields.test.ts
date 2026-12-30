import { describe, expect, it } from "vite-plus/test";
import {
  copyValue,
  displayValue,
  inspectorLines,
  togglePin,
  type FieldId,
  type Line,
} from "./fields";
import { frame, found, SELECTION, setup } from "./inspectionTestRig";
import type { FieldGroupWire, FieldWire, LeafWire } from "../stream/protocol";

const DOTTED: FieldId = { group: "debug", path: ["a.b"] };
const NESTED: FieldId = { group: "debug", path: ["a", "b"] };
const CLASS: FieldId = { group: "classification", path: ["class"] };
const text = (value: string): LeafWire => ({ kind: "text", value });
const int = (value: string): LeafWire => ({ kind: "int", value });
const float = (value: number): LeafWire => ({ kind: "float", value });
const NULL: LeafWire = { kind: "null" };
const field = ({ group, path }: FieldId, value: LeafWire): FieldWire => ({
  group,
  path: [...path],
  value,
});
const NONE = new Set<FieldGroupWire>();
const shown = (lines: readonly Line[]) =>
  lines.map((line) => (line.kind === "field" ? line.value : line.kind));

describe("pinned fields", () => {
  it("follow a field's group and path across samples, in pin order, and say when it is missing", () => {
    const pins = [DOTTED, CLASS, NESTED].reduce<readonly FieldId[]>(togglePin, []);
    const { inspections, reply, answer } = setup();
    inspections.follow([frame(0)]);
    inspections.select(SELECTION);
    inspections.setPins(pins);
    const car = field(CLASS, text("car"));
    const nested = field(NESTED, int("1"));
    const dotted = field(DOTTED, int("2"));
    const rows = () => {
      const view = inspections.view;
      if (view.state !== "ready") throw Error("expected a ready inspection");
      return inspectorLines(view.fields, pins, NONE, view.selection.entity, view.pins).pinned;
    };
    inspections.receive(reply(0, found(car, nested, dotted)));
    answer({
      state: "Pins",
      fields: [
        [1, car],
        [2, nested],
        [0, dotted],
      ],
      next: null,
    });
    expect(rows().map((line) => ("label" in line ? line.label : ""))).toEqual([
      "debug.a.b",
      "classification.class",
      "debug.a.b",
    ]);
    expect(shown(rows())).toEqual([int("2"), text("car"), int("1")]);

    inspections.follow([frame(1)]);
    const bus = field(CLASS, text("bus"));
    inspections.receive(reply(1, found(bus)));
    answer({ state: "Pins", fields: [[1, bus]], next: null });
    expect(shown(rows())).toEqual(["unavailable", text("bus"), "unavailable"]);
    expect(togglePin(pins, CLASS)).toEqual([DOTTED, NESTED]);
  });
});

describe("values", () => {
  it("are shown rounded and copied whole", () => {
    const leaves: LeafWire[] = [
      int("3"),
      float(0.123456),
      float(-12.3456),
      float(12345.678),
      float(1e21),
      { kind: "bool", value: true },
      NULL,
      text("text"),
    ];
    expect(leaves.map(displayValue)).toEqual([
      "3",
      "0.1235",
      "-12.35",
      "12345.7",
      "1e+21",
      "true",
      "null",
      "text",
    ]);
    expect(copyValue({ value: float(0.123456) })).toBe("0.123456");
    expect(copyValue({ value: NULL })).toBe("null");
    expect(copyValue({ value: float(0.9), rgb: [255, 10, 0] })).toBe("0.9 #ff0a00");
  });

  it("keep an integer beyond 2^53 exact when shown and copied", () => {
    const value = int("9223372036854775807");
    expect(displayValue(value)).toBe("9223372036854775807");
    expect(copyValue({ value })).toBe("9223372036854775807");
  });
});

describe("the list", () => {
  const colour = (parent: string, name: string, rgb: [number, number, number]): FieldWire => ({
    group: "classification",
    path: ["attributes", parent, name],
    value: float(0.5),
    rgb,
  });
  const fields = [
    field(CLASS, text("car")),
    colour("vehicle_colors", "red", [255, 0, 0]),
    colour("vehicle_colors", "blue", [0, 0, 255]),
    colour("upper_clothing_colors", "red", [255, 0, 0]),
    { group: "images" as const, path: ["0", "data"], value: text("3 bytes") },
  ];

  it("leads with the id, which cannot be pinned, and puts a heading before each run of colours, uncounted", () => {
    const { lines } = inspectorLines(fields, [], NONE, "7");
    expect(lines.map((line) => (line.kind === "caption" ? line.heading : line.kind))).toEqual([
      "field",
      "Classification",
      "field",
      "heading",
      "field",
      "field",
      "heading",
      "field",
      "Images",
      "field",
    ]);
    expect(lines[0]).toMatchObject({ label: "id", value: text("7"), id: null });
    expect(lines.filter((line) => line.kind === "heading")).toEqual([
      { kind: "heading", heading: "vehicle colors" },
      { kind: "heading", heading: "upper clothing colors" },
    ]);
    expect(lines.filter((line) => line.kind === "caption").map((line) => line.count)).toEqual([
      4, 1,
    ]);
    // A colour is named by its colour.
    expect(lines.find((line) => line.kind === "field" && line.rgb)).toMatchObject({ label: "red" });
  });
});

it("allows removing a legacy pin and limits how many fields can be pinned", () => {
  const legacy = { group: "debug" as const, path: ["legacy"] };
  expect(togglePin([legacy], { ...legacy, identity: "digest" })).toEqual([]);
  let bounded: readonly FieldId[] = [];
  for (let index = 0; index < 64; index++)
    bounded = togglePin(bounded, { group: "debug", path: [String(index)] });
  expect(bounded).toHaveLength(64);
  expect(togglePin(bounded, { group: "debug", path: ["65th"] })).toBe(bounded);
});

it("saves a pin label within 65,536 UTF-8 bytes without cutting a code point", () => {
  const prefix = "界".repeat(21845);
  const value: FieldWire = {
    group: "debug",
    identity: "full-path-digest",
    path: [`${prefix}😀ab`],
    value: int("1"),
  };
  const row = inspectorLines([value], [], NONE, "7").lines.find(
    (line) => line.kind === "field" && line.id,
  );
  if (row?.kind !== "field" || !row.id) throw Error("pinnable field");
  const saved = JSON.parse(JSON.stringify(togglePin([], row.id))) as FieldId[];
  expect(saved[0].path).toEqual([prefix]);
  expect(new TextEncoder().encode(saved[0].path.join("")).length).toBe(65535);
  expect(saved[0].identity).toBe("full-path-digest");
});
