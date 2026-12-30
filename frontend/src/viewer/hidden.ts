import type { EntryInfo, RowInfo } from "../generated/api";

/** What the user hid in the workspace tree: whole entries and single lanes. */
export type Hidden = {
  entry(id: string): boolean;
  lane(entry: string, label: string): boolean;
  canRestore(entry: string): boolean;
};

/** Nothing hidden. */
export const NOTHING_HIDDEN: Hidden = {
  entry: () => false,
  lane: () => false,
  canRestore: () => false,
};

/** The slots visible without a playlist override, including lanes whose display name varies by clip. */
export function visibleSlots(
  entry: Pick<EntryInfo, "id" | "lanes" | "slots">,
  hidden: Hidden,
): string[] {
  return (entry.slots ?? entry.lanes).filter((_, i) => !hidden.lane(entry.id, entry.lanes[i]));
}

/** Keep the full selection across partial matches. No match leaves the clip's own visibility intact. */
export function keptVisibility(
  entry: Pick<EntryInfo, "lanes" | "slots">,
  kept: string[],
): Hidden | undefined {
  const slots = entry.slots ?? entry.lanes;
  const selected = new Set(kept);
  const labels = new Set(entry.lanes.filter((_, i) => selected.has(slots[i])));
  if (!labels.size) return undefined;
  return { ...NOTHING_HIDDEN, lane: (_, label) => !labels.has(label) };
}

const laneKey = (entry: string, label: string): string => `${entry}\u001f${label}`;

/** What the workspace's rows say is hidden. A video item's row stands for its one entry. */
export function hiddenOf(rows: readonly RowInfo[]): Hidden {
  const entries = new Set<string>();
  const lanes = new Set<string>();
  const comparisons = new Set<string>();
  for (const row of rows) {
    if (row.entry === null) continue;
    if (row.restore_lanes) comparisons.add(row.entry);
    if (!row.hidden) continue;
    if (row.kind === "lane") lanes.add(laneKey(row.entry, row.label));
    else entries.add(row.entry);
  }
  return {
    entry: (id) => entries.has(id),
    lane: (entry, label) => lanes.has(laneKey(entry, label)),
    canRestore: (id) => comparisons.has(id),
  };
}
