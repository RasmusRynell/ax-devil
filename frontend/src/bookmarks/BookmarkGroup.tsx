import type { BookmarkGroupInfo, BookmarkInfo, BookmarkKind } from "../generated/api";
import { ContextMenu } from "../kit/ContextMenu";
import { Icon } from "../kit/Icon";
import { CHECK, KIND, QUIET } from "../kit/look";
import type { MenuCommand, MenuEntry } from "../kit/Menu";
import { labelOf, KINDS, subtitleOf, titleOf } from "./groups";

/** The colour of a bookmark's icon: muted for a note, the live colour for an issue, then success and the accent. */
const MARKS: Record<BookmarkKind, string> = {
  note: "text-muted",
  issue: KIND.live,
  example: "text-success",
  question: "text-accent",
};

const OPEN = "open";
const OPEN_SIDE = "open-side";
const RENAME = "rename";
const REMOVE = "remove";
const KIND_PREFIX = "kind:";

/** What a bookmark's menu offers: Open, Open to the Side, Rename, its Kind with the current one checked, and Remove. */
function menuOf(openable: boolean, mayEdit: boolean): MenuEntry[] {
  return [
    { kind: "action", id: OPEN, label: "Open", disabled: !openable },
    { kind: "action", id: OPEN_SIDE, label: "Open to the Side", disabled: !openable },
    { kind: "separator" },
    { kind: "action", id: RENAME, label: "Rename", disabled: !mayEdit },
    {
      kind: "submenu",
      label: "Kind",
      items: KINDS.map(([kind, name]) => ({
        kind: "check",
        id: `${KIND_PREFIX}${kind}`,
        label: name,
        disabled: !mayEdit,
      })),
    },
    { kind: "separator" },
    { kind: "action", id: REMOVE, label: "Remove", disabled: !mayEdit },
  ];
}

/** What a bookmark's row asks of its owner. */
export interface RowActions {
  open: (group: BookmarkGroupInfo, bookmark: BookmarkInfo, side?: boolean) => void;
  rename: (bookmark: BookmarkInfo) => void;
  kind: (bookmark: BookmarkInfo, kind: BookmarkKind) => void;
  remove: (bookmark: BookmarkInfo) => void;
  review: (group: BookmarkGroupInfo) => void;
}

/**
 * One video or entry with bookmarks or a reviewed mark: its title, count and review checkbox, then a row for each bookmark.
 * A click on a row opens its frame; the row's menu opens it (or to the side), renames it, changes its kind or removes
 * it. A group whose target is gone is dimmed, its rows say Missing and do not open, and its review mark can only be
 * cleared. While its item resolves its rows do not open yet.
 */
export function BookmarkGroup({
  group,
  active,
  mayEdit,
  open,
  onToggle,
  actions,
}: {
  group: BookmarkGroupInfo;
  /** The id of the bookmark opened last, marked with the accent edge. */
  active: string | null;
  mayEdit: boolean;
  /** Whether the group's bookmarks are expanded. */
  open: boolean;
  onToggle: () => void;
  actions: RowActions;
}) {
  const { standing } = group;
  const missing = standing.status === "Missing";
  const openable = standing.status === "Open";
  const title = titleOf(group);
  const count = group.bookmarks.length;
  return (
    <section aria-label={title} className={`flex flex-col ${missing ? "opacity-60" : ""}`}>
      <div className="flex min-h-row items-center gap-s">
        <h3 title={title} className="m-0 min-w-0 flex-1 truncate text-aside font-semibold">
          {count > 0 ? (
            <button
              type="button"
              className={`${QUIET} w-full justify-start gap-xs px-xs!`}
              aria-label={open ? `Collapse ${title}` : `Expand ${title}`}
              data-cursor-id={`bookmark-group:${group.key}`}
              aria-expanded={open}
              onClick={onToggle}
            >
              <Icon name={open ? "chevron-down" : "chevron-right"} className="text-muted" />
              <span className="min-w-0 truncate">{group.entry || group.item_name}</span>
              <span className="ml-auto shrink-0 text-small font-normal text-muted">{count}</span>
            </button>
          ) : (
            <span className="pl-s">{group.entry || group.item_name}</span>
          )}
        </h3>
        {(openable || group.reviewed) && (
          <label
            className="flex size-target shrink-0 items-center justify-center"
            title={group.reviewed ? "Mark to review" : "Mark reviewed"}
          >
            <input
              type="checkbox"
              className={CHECK}
              data-cursor-id={`review:${group.key}`}
              aria-label={`Reviewed ${title}`}
              checked={group.reviewed}
              disabled={!mayEdit}
              onChange={() => actions.review(group)}
            />
          </label>
        )}
      </div>
      {open &&
        group.bookmarks.map((bookmark) => (
          <ContextMenu
            key={bookmark.id}
            entries={menuOf(openable, mayEdit)}
            checked={new Set([`${KIND_PREFIX}${bookmark.kind}`])}
            onSelect={({ id }: MenuCommand) => {
              if (id === OPEN) actions.open(group, bookmark, false);
              else if (id === OPEN_SIDE) actions.open(group, bookmark, true);
              else if (id === RENAME) actions.rename(bookmark);
              else if (id === REMOVE) actions.remove(bookmark);
              else actions.kind(bookmark, id.slice(KIND_PREFIX.length) as BookmarkKind);
            }}
          >
            <button
              type="button"
              data-cursor-id={`bookmark:${bookmark.id}`}
              // Not `disabled`: a row that cannot open still has its menu.
              aria-disabled={!openable}
              aria-current={bookmark.id === active || undefined}
              onClick={() => openable && actions.open(group, bookmark)}
              className="flex w-full min-w-0 items-center rounded-control border-l-edge border-transparent bg-transparent py-xs pr-m text-left text-fg not-aria-disabled:hover:bg-hover focus-ring-inset aria-[current=true]:border-accent aria-[current=true]:bg-hover aria-disabled:cursor-default"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-xs">
                  <Icon name="bookmark" className={MARKS[bookmark.kind]} />
                  <span className="min-w-0 truncate">{labelOf(bookmark)}</span>
                </span>
                <span className="flex gap-xs text-small text-muted tabular-nums">
                  <span aria-hidden className="w-icon shrink-0" />
                  <span className="min-w-0 truncate">
                    {missing ? "Missing" : subtitleOf(bookmark)}
                  </span>
                </span>
              </span>
            </button>
          </ContextMenu>
        ))}
    </section>
  );
}
