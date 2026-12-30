import { expect, it, vi } from "vite-plus/test";
import { inspectorLines, togglePin, type FieldId } from "./fields";
import { frame, SELECTION, setup } from "./inspectionTestRig";
import type { FieldWire } from "../stream/protocol";

it("resolves a page-two pin on page one and afresh on each sample, including whole-value copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    const { inspections: owner, reply, sent, answer } = setup();
    const first: FieldWire = { group: "geometry", path: ["x"], value: { kind: "float", value: 0 } };
    const late = (text: string, ordinal: number): FieldWire => ({
      group: "debug",
      path: ["late"],
      identity: "digest-of-full-path",
      value: { kind: "text", value: text },
      path_cut: [ordinal, 9000000],
      cut: [ordinal, 20000],
    });
    const initial = (sample: number) =>
      owner.receive(
        reply(sample, {
          state: "Found",
          fields: [first],
          truncated: true,
          continuation: { token: `sample-${sample}`, next: 4096 },
        }),
      );
    const access = () => {
      const view = owner.view;
      if (view.state !== "ready" || !view.access) throw Error("ready");
      return view.access;
    };
    owner.follow([frame(0)]);
    owner.select(SELECTION);
    initial(0);
    access().next?.();
    const original = late("old preview", 4096);
    answer({ state: "Page", fields: [original], next: null });
    const page = owner.view;
    if (page.state !== "ready") throw Error("expected page two");
    const line = inspectorLines(page.fields, [], new Set(), "7").lines.find(
      (line) => line.kind === "field" && line.id,
    );
    if (line?.kind !== "field" || !line.id) throw Error("expected a pinnable field");
    const pins = JSON.parse(JSON.stringify(togglePin([], line.id))) as FieldId[];
    owner.setPins(pins);
    expect(sent.at(-1)).toMatchObject({
      pins: [{ group: "debug", identity: "digest-of-full-path", path: [] }],
      offset: 0,
    });
    answer({ state: "Pins", fields: [], next: 4096 });
    answer({ state: "Pins", fields: [[0, original]], next: null });
    access().first?.();
    answer({ state: "Page", fields: [first], next: 4096 });
    const pinned = () => {
      const view = owner.view;
      if (view.state !== "ready") throw Error("ready");
      return inspectorLines(view.fields, pins, new Set(), "7", view.pins).pinned[0];
    };
    expect(pinned()).toMatchObject({ kind: "field", value: { value: "old preview" } });
    owner.follow([frame(1)]);
    initial(1);
    expect(pinned()).toMatchObject({ kind: "unavailable", pending: true });
    expect(sent.at(-1)).toMatchObject({
      pins: [{ group: "debug", identity: "digest-of-full-path", path: [] }],
      token: "sample-1",
    });
    // A vanished ordinal must not cancel the active pin scan.
    access().copy(4096);
    answer({ state: "Pins", fields: [[0, late("new preview", 5000)]], next: null });
    expect(pinned()).toMatchObject({ kind: "field", value: { value: "new preview" } });
    const current = pinned();
    if (current.kind !== "field" || !current.cut || !current.id) throw Error("expected a preview");
    expect(togglePin(pins, current.id)).toEqual([]);
    access().copy(current.cut[0]);
    expect(sent.at(-1)).toMatchObject({ field: 5000, token: "sample-1" });
    answer({ state: "Chunk", text: "n".repeat(20000), total: 20000, next: null });
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("n".repeat(20000));
    owner.follow([frame(2)]);
    initial(2);
    answer({ state: "Pins", fields: [], next: null });
    expect(pinned()).toMatchObject({ kind: "unavailable", pending: false });
  } finally {
    vi.unstubAllGlobals();
  }
});
