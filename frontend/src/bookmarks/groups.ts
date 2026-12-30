import type { BookmarkGroupInfo, BookmarkInfo, BookmarkKind } from "../generated/api";
import { casefold } from "../casefold";
import { timecode } from "../playback/timecode";

/** The kinds in the order the filter and the kind menu list them, with their names. */
export const KINDS: readonly (readonly [BookmarkKind, string])[] = [
  ["note", "Note"],
  ["issue", "Issue"],
  ["example", "Example"],
  ["question", "Question"],
];

const NAMES = new Map(KINDS);

/** The kind's name. */
export const kindName = (kind: BookmarkKind): string => NAMES.get(kind) ?? kind;

/** What a bookmark is called: its text, else its frame. */
export const labelOf = ({ note, frame }: BookmarkInfo): string => note || `Frame ${frame}`;

/** What a bookmark's row says under its label: its time, frame and kind. */
export const subtitleOf = ({ time_us, frame, kind, note }: BookmarkInfo): string =>
  [timecode(time_us), note && `#${frame}`, kindName(kind)].filter(Boolean).join(" · ");

/** A group's title: its item, then its entry for a playlist entry. */
export const titleOf = ({ item_name, entry }: BookmarkGroupInfo): string =>
  entry ? `${item_name} › ${entry}` : item_name;

/**
 * The bookmarks and review marks as data, whatever order the groups come in and whatever their targets resolve to:
 * equal text means no bookmark or review mark changed.
 */
export const marksOf = (groups: readonly BookmarkGroupInfo[]): string =>
  JSON.stringify([
    groups.flatMap(({ bookmarks }) => bookmarks).sort((a, b) => (a.id < b.id ? -1 : 1)),
    groups
      .filter(({ reviewed }) => reviewed)
      .map(({ key }) => key)
      .sort(),
  ]);

/** How many bookmarks the groups hold. */
export const countOf = (groups: readonly BookmarkGroupInfo[]): number =>
  groups.reduce((total, group) => total + group.bookmarks.length, 0);

/**
 * The groups with only the bookmarks of `kind` (any when `null`) whose label or group title holds `query`, ignoring
 * case and surrounding spaces. A group left without bookmarks drops out, except that a reviewed one that had none
 * stays while no kind is chosen and the query matches its title.
 */
export function filterGroups(
  groups: readonly BookmarkGroupInfo[],
  query: string,
  kind: BookmarkKind | null,
): BookmarkGroupInfo[] {
  const needle = casefold(query.trim());
  return groups.flatMap((group) => {
    const titled = casefold(titleOf(group)).includes(needle);
    const bookmarks = group.bookmarks.filter(
      (bookmark) =>
        (kind === null || bookmark.kind === kind) &&
        (titled || casefold(labelOf(bookmark)).includes(needle)),
    );
    const kept = bookmarks.length > 0 || (group.bookmarks.length === 0 && kind === null && titled);
    return kept ? [{ ...group, bookmarks }] : [];
  });
}
