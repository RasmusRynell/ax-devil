import { useEffect, useMemo, useState } from "react";
import type {
  BookmarkCommand,
  BookmarkGroupInfo,
  BookmarkInfo,
  BookmarkKind,
} from "../generated/api";
import { Button } from "../kit/Button";
import { ChoiceChips } from "../kit/Chips";
import { SearchField } from "../kit/Fields";
import { IconButton } from "../kit/IconButton";
import { Refusal } from "../kit/Refusal";
import { withKey } from "../kit/sets";
import { useCan, useCommand, useDoc } from "../session/session";
import { useKept } from "../kit/keptState";
import { useShow } from "../viewer/useViewers";
import { BookmarkGroup, type RowActions } from "./BookmarkGroup";
import { useExportBookmarks } from "./ExportBookmarks";
import { countOf, filterGroups, KINDS, labelOf, marksOf } from "./groups";
import { RenameBookmark } from "./RenameBookmark";
import { useAskSeek } from "./viewerLink";

type Filter = "all" | BookmarkKind;

const FILTERS: readonly (readonly [Filter, string])[] = [
  ["all", "All"],
  ...KINDS.filter(([kind]) => kind !== "note"),
  ["note", "Note"],
];

const NONE: readonly BookmarkGroupInfo[] = [];
const NO_FOLDED: ReadonlySet<string> = new Set();

/**
 * The bookmarks of the workspace's videos and playlist entries, a group for each. Above them Search, Add bookmark,
 * a filter by kind and Export CSV, which writes every bookmark whatever the search and filter show. With no bookmark
 * there is an empty state with an Add bookmark action when a recording is open; with some but none matching, "No matches".
 */
export function BookmarksView({ onAdd }: { onAdd?: () => void } = {}) {
  const workspace = useDoc()?.workspace;
  const groups = workspace?.bookmarks ?? NONE;
  const command = useCommand();
  const show = useShow();
  const ask = useAskSeek();
  const mayEdit = useCan("content");
  const [query, setQuery] = useKept("bookmarks:query", "");
  const [filter, setFilter] = useKept<Filter>("bookmarks:filter", "all");
  const [folded, setFolded] = useKept("bookmarks:folded", NO_FOLDED);
  const [renaming, setRenaming] = useState<BookmarkInfo | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The bookmark opened last is marked, through a switch to another view, until a bookmark or review mark changes or
  // another workspace replaces this one; a target that resolves again, in another order, leaves the mark alone.
  const marks = useMemo(() => marksOf(groups), [groups]);
  const epoch = workspace?.epoch;
  const [opened, setOpened] = useKept<{ id: string; marks: string; epoch?: number } | null>(
    "bookmarks:opened",
    null,
  );
  const current = opened?.marks === marks && opened.epoch === epoch ? opened : null;
  useEffect(() => {
    if (opened && !current) setOpened(null);
  }, [opened, current, setOpened]);
  const total = countOf(groups);
  const { filterOptions, emptyKinds } = useMemo(() => {
    const byKind = new Map<BookmarkKind, number>();
    for (const group of groups) {
      for (const bookmark of group.bookmarks) {
        byKind.set(bookmark.kind, (byKind.get(bookmark.kind) ?? 0) + 1);
      }
    }
    const empty = new Set<Filter>();
    const options = FILTERS.map(([key, label]) => {
      const count = key === "all" ? total : (byKind.get(key) ?? 0);
      if (count === 0) empty.add(key);
      return [key, `${label} ${count}`] as const;
    });
    return { filterOptions: options, emptyKinds: empty };
  }, [groups, total]);
  // Search and kind are on screen only while a bookmark exists; without one they filter nothing, so a reviewed-only
  // group cannot be hidden by controls that are not there to reset.
  const filtering = total > 0;
  const shown = useMemo(
    () => (filtering ? filterGroups(groups, query, filter === "all" ? null : filter) : groups),
    [groups, query, filter, filtering],
  );

  const fail = (error: unknown) =>
    setProblem(error instanceof Error ? error.message : String(error));
  const exportCsv = useExportBookmarks(fail);
  const send = (change: BookmarkCommand) =>
    command({ type: "content", command: { type: "bookmark", command: change } }).then(
      () => setProblem(null),
      fail,
    );
  const actions: RowActions = {
    open: ({ item, target, standing }, { id, frame }, side = false) => {
      if (standing.status !== "Open") return;
      // A video's viewer shows its one entry; a playlist's is told which. A viewer already showing it is brought
      // forward, the front one first; else it opens as an ordinary Open does (or to the side when asked).
      show(item, target === null ? undefined : standing.entry, { side, reuse: !side }).then(() => {
        setProblem(null);
        setOpened({ id, marks, epoch });
        ask({ entry: standing.entry, frame });
      }, fail);
    },
    rename: setRenaming,
    kind: ({ id }, kind) => void send({ type: "edit", id, kind }),
    remove: ({ id }) => void send({ type: "remove", id }),
    review: ({ item, target, reviewed }) =>
      void send({ type: "setReviewed", item, entry: target ?? undefined, reviewed: !reviewed }),
  };

  const searching = query.trim() !== "";

  return (
    <section aria-label="Bookmarks" className="flex min-h-0 flex-1 flex-col gap-xs">
      {total > 0 && (
        <div className="flex shrink-0 flex-col gap-s px-m">
          <div className="flex items-center gap-xs">
            <SearchField
              placeholder="Search bookmarks"
              query={{ value: query, onChange: setQuery }}
              className="min-w-search-least flex-1"
            />
            {mayEdit && (
              <IconButton icon="plus" label="Add bookmark" disabled={!onAdd} onClick={onAdd} />
            )}
            <IconButton icon="download" label="Export CSV" onClick={exportCsv} />
          </div>
          <ChoiceChips
            label="Kind"
            options={filterOptions}
            dimmed={emptyKinds}
            value={filter}
            onChange={setFilter}
          />
        </div>
      )}
      {problem && (
        <div className="px-m">
          <Refusal reason={problem} />
        </div>
      )}
      {groups.length === 0 ? (
        <div className="flex flex-col items-start gap-m px-m py-s">
          <p className="m-0 text-muted">No bookmarks</p>
          {mayEdit &&
            (onAdd ? (
              <Button primary size="small" onClick={onAdd}>
                Add bookmark
              </Button>
            ) : (
              <p className="m-0 text-small text-muted">
                Open a recording to bookmark frames from the transport bar or with the bookmark
                shortcut.
              </p>
            ))}
        </div>
      ) : shown.length === 0 ? (
        <p className="m-0 px-m text-small text-muted">No matches</p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {shown.map((group) => (
            <BookmarkGroup
              key={group.key}
              group={group}
              active={current?.id ?? null}
              mayEdit={mayEdit}
              open={searching || !folded.has(group.key)}
              onToggle={() => setFolded((now) => withKey(now, group.key, !now.has(group.key)))}
              actions={actions}
            />
          ))}
        </div>
      )}
      {renaming && (
        <RenameBookmark
          label={labelOf(renaming)}
          fallback={labelOf({ ...renaming, note: "" })}
          onRename={(note) => void send({ type: "edit", id: renaming.id, note })}
          onClose={() => setRenaming(null)}
        />
      )}
    </section>
  );
}
