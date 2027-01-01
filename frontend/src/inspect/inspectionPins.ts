import { MAX_INSPECTION_PINS } from "../generated/api";
import { fieldKey, type FieldId, type PinFields } from "./fields";
import type { FieldWire } from "../stream/protocol";

/** Pinned identities and current-sample previews. Request ordering belongs solely to Inspections. */
export class InspectionPins {
  ids: readonly FieldId[] = [];
  fields: PinFields = new Map();
  next: number | null = null;
  /** Replaces the requested identities, discarding all values until this sample is resolved. */
  set(ids: readonly FieldId[]): boolean {
    if (
      ids.length === this.ids.length &&
      ids.every((id, i) => fieldKey(id) === fieldKey(this.ids[i]))
    )
      return false;
    this.ids = ids.slice(0, MAX_INSPECTION_PINS);
    this.clear();
    return true;
  }
  /** Discards current-sample values without forgetting the user's identities. */
  clear(): void {
    this.fields = new Map(this.ids.map((id) => [fieldKey(id), undefined]));
    this.next = this.ids.length ? 0 : null;
  }
  /** A cancelled reply may already have advanced the server cursor; resume only by restarting at zero. */
  restart(): void {
    this.next = this.ids.length ? 0 : null;
  }
  /** Stops a refused attempt without labelling unresolved fields absent. */
  refuse(): void {
    const fields = new Map(this.fields);
    for (const [key, field] of fields) if (field === undefined) fields.set(key, "unavailable");
    this.fields = fields;
    this.next = null;
  }
  /** Accepts only an owner-ordered reply; undefined is pending, null is confirmed absent. */
  accept(fields: readonly (readonly [number, FieldWire])[], next: number | null): void {
    const resolved = new Map(this.fields);
    for (const [index, field] of fields) {
      const id = this.ids[index];
      if (!id) continue;
      const key = fieldKey(id);
      if (resolved.get(key) === undefined) resolved.set(key, field);
    }
    if (next === null)
      for (const [key, field] of resolved) if (field === undefined) resolved.set(key, null);
    this.fields = resolved;
    this.next = next;
  }
  /** Bounded digest requests; legacy saved pins use their segmented path. */
  wanted(): { group: FieldId["group"]; identity?: string; path: string[] }[] {
    return this.ids.map((id) => ({
      group: id.group,
      identity: id.identity,
      path: id.identity ? [] : [...id.path],
    }));
  }
}
