import { casefold } from "../casefold";
import { matchesRow, visibleRows, type TreeRow, type TreeSection } from "./treeModel";

const EXPANDED: ReadonlySet<string> = new Set();

type Group = { kind: "group"; row: TreeRow; count: number };
type Recording = { kind: "recording"; row: TreeRow; matches: TreeRow[] };

/** A single virtual list of playlist headings and recordings. Matching lanes stay with the picture they describe. */
export function recordings(
  sections: readonly TreeSection[],
  opened: ReadonlySet<string>,
  showHidden: boolean,
  query: string,
  folded: ReadonlySet<string>,
) {
  const needle = casefold(query.trim());
  const rows: (Group | Recording)[] = [];
  for (const section of sections) {
    let group: Group | undefined;
    let recording: Recording | undefined;
    for (const { row } of visibleRows(section.rows, EXPANDED, showHidden, query)) {
      const { info } = row;
      if (info.kind === "lane") {
        if (needle && recording && matchesRow(row, needle)) recording.matches.push(row);
        continue;
      }
      recording = undefined;
      if (row.parent === null) group = undefined;
      if (info.kind === "playlist") {
        group = { kind: "group", row, count: 0 };
        rows.push(group);
        continue;
      }
      if (!needle && opened.has(info.key)) continue;
      if (group) {
        group.count++;
        if (folded.has(group.row.info.key)) continue;
      }
      recording = { kind: "recording", row, matches: [] };
      rows.push(recording);
    }
  }
  return rows;
}
