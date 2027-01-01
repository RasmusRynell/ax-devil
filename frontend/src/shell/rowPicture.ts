import type { ItemState } from "../generated/api";
import type { Hidden } from "../viewer/hidden";
import { entriesOf, shownEntry } from "../viewer/shownEntry";
import type { TreeRow } from "./treeModel";

/**
 * The URL of the picture a row shows: the first frame of its entry, or a live stream's own picture (the
 * backend answers by item); none for lanes, playlists and rows that are not Ready, and while the seat has no Files
 * grant (`session` is null), which the backend checks too.
 */
export function pictureUrl(
  { info, item, itemKind }: TreeRow,
  session: string | null,
): string | undefined {
  const entry = itemKind === "live" ? item : info.entry;
  if (!session || !entry || info.status.status !== "Ready") return undefined;
  if (info.kind !== "item" && info.kind !== "entry") return undefined;
  return `/api/thumbnail?${new URLSearchParams({ session, entry })}`;
}

/** The content a hosted pane shows, including the default entry before the server settles its view. */
export function paneRow(
  tree: readonly TreeRow[],
  item: ItemState,
  hidden: Hidden,
  requested?: string,
) {
  const { resolution } = item;
  const entry =
    resolution.status === "Resolved"
      ? shownEntry(entriesOf(resolution.content), hidden, requested)
      : undefined;
  return tree.find(
    ({ item: id, info }) =>
      id === item.id &&
      (info.kind === "item" || info.kind === "entry") &&
      (entry ? info.entry === entry.id : info.kind === "item"),
  );
}
