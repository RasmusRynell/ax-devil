import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MenuButton } from "../kit/Button";
import { SearchField } from "../kit/Fields";
import { IconToggle } from "../kit/IconToggle";
import type { MenuCommand, MenuEntry } from "../kit/Menu";
import { Refusal } from "../kit/Refusal";
import { withKey } from "../kit/sets";
import { SectionCaption } from "../kit/SectionCaption";
import { useCan, useSession } from "../session/session";
import { exportOf, useExportTargets } from "../viewer/exportTargets";
import { useKept } from "../kit/keptState";
import { useFolds } from "./RevealShown";
import { unfold } from "./reveal";
import {
  filteredOut,
  ORDERS,
  sectionsOf,
  visibleRows,
  type Order,
  type SectionId,
  type TreeRow,
} from "./treeModel";
import { useRowActions } from "./useRowActions";
import { TreeList } from "./tree/TreeList";
import { useTreeMenu } from "./tree/useTreeMenu";
import type { BuiltinView } from "./views";
import { placeWorkspace } from "./workspaceLook";
import { OfflineLibrary, useOfflineLibrary } from "./OfflineLibrary";

const NO_CLOSED: ReadonlySet<string> = new Set();
const NO_FOLDED: ReadonlySet<SectionId> = new Set();

/**
 * The workspace's items as a tree in the `listed` sections: each item, then its entries and their lanes. The rows of the
 * item the front viewer shows are revealed, and a row the viewer moves on from closes. Search (`search` is its
 * placeholder), Sort (by the `orders`), Show hidden and folds are kept per `view` by the window. While searching, every
 * row with a match inside is expanded, and clearing the search brings the user's folds back. `empty` is said when the
 * workspace has nothing to list.
 */
export function WorkspaceTree({
  view,
  listed,
  orders,
  search,
  empty,
}: {
  view: BuiltinView;
  listed: readonly SectionId[];
  orders: readonly Order[];
  search: string;
  empty: string;
}) {
  const actions = useRowActions();
  // Pictures need the Files grant, which the backend checks too.
  const files = useCan("host");
  const session = useSession().session?.id;
  const {
    tree,
    statuses,
    openKeys,
    powers,
    problem,
    dialogs,
    open,
    stop,
    toggleHidden,
    editRow,
    removeRow,
  } = actions;
  // An open menu follows viewers that open or close under it.
  useExportTargets();
  // What the user set up in this view stays while the window shows another view or hides the sidebar.
  const [showHidden, setShowHidden] = useKept(`${view}:showHidden`, false);
  const [query, setQuery] = useKept(`${view}:query`, "");
  const library = useOfflineLibrary(view === "offline", query);
  const [order, setOrder] = useKept<Order>(`${view}:order`, "workspace");
  const [held, setHeld] = useFolds(view);
  const { collapsed } = held;
  // What the user closed since the search text last changed; the search ignores the saved folds above.
  const [closed, setClosed] = useKept(`${view}:closed`, NO_CLOSED);
  const [folded, setFolded] = useKept(`${view}:folded`, NO_FOLDED);
  const [current, setCurrent] = useState<string | null>(null);
  const prefix = useId();
  const root = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lastAt = useRef(0);
  // The section whose tree went away with the focus in it, until the focus is placed again.
  const lost = useRef<SectionId | null>(null);

  const live = useMemo(
    () => new Set([...statuses].flatMap(([item, { anyLive }]) => (anyLive ? [item] : []))),
    [statuses],
  );
  const searching = query.trim() !== "";
  const folds = searching ? closed : collapsed;
  const sections = useMemo(
    () =>
      sectionsOf(tree, live, listed, order).map((section) => {
        const shown = visibleRows(section.rows, folds, showHidden, query);
        return {
          section,
          shown,
          out: filteredOut(section.rows, showHidden, query),
          unfolded: searching
            ? shown.length > 0 && !closed.has(`section:${section.id}`)
            : !folded.has(section.id) || held.revealed.has(section.id),
        };
      }),
    [tree, live, listed, order, folds, showHidden, query, folded, held.revealed, closed, searching],
  );
  const noMatches =
    searching && sections.length > 0 && sections.every(({ shown, out }) => !shown.length && !out);
  const placed = useMemo(
    () =>
      sections.map(({ shown }) =>
        placeWorkspace(shown, {
          collapsed: folds,
          open: openKeys,
          hides: powers.content,
          session: (files && session) || null,
        }),
      ),
    [sections, folds, openKeys, powers.content, files, session],
  );

  // The rows of the unfolded sections in the order the keyboard walks them, and where each section's begin.
  const walk = useMemo(() => {
    const starts = new Map<SectionId, number>();
    const rows: { id: SectionId; key: string }[] = [];
    for (const { section, shown, unfolded } of sections) {
      if (!unfolded) continue;
      starts.set(section.id, rows.length);
      for (const { row } of shown) rows.push({ id: section.id, key: row.info.key });
    }
    return { rows, starts };
  }, [sections]);
  // A row that went away (hidden, say) leaves the position where it was, on the row that took its place.
  const found = walk.rows.findIndex(({ key }) => key === current);
  const at =
    current === null ? -1 : found >= 0 ? found : Math.min(lastAt.current, walk.rows.length - 1);
  const onRow = walk.rows[at]?.key ?? null;
  useEffect(() => {
    lastAt.current = Math.max(at, 0);
  });

  const inSection = (id: SectionId, selector: string) =>
    root.current?.querySelector<HTMLElement>(`[data-section="${id}"] ${selector}`);
  const go = (index: number) => {
    const next = walk.rows[Math.max(0, Math.min(walk.rows.length - 1, index))];
    if (next) setCurrent(next.key);
  };
  // The focus follows the keyboard's row: if it was on one of the trees (or left with one that went away), it goes to
  // the tree of the row the keyboard is on, else to the caption of the section that lost its rows.
  useLayoutEffect(() => {
    const gone = lost.current;
    lost.current = null;
    const on = document.activeElement;
    // Only a tree itself follows; a control inside one, such as a warnings button, keeps the focus it took.
    if (
      gone === null &&
      !(on?.matches('[data-section] [role="tree"]') && root.current?.contains(on))
    )
      return;
    const next = walk.rows[at];
    const tree = next && inSection(next.id, '[role="tree"]');
    if (next && tree) {
      if (!tree.contains(document.activeElement)) tree.focus({ preventScroll: true });
      if (next.key !== current) setCurrent(next.key);
    } else if (gone !== null)
      (
        inSection(gone, "button[aria-expanded]") ??
        root.current?.querySelector<HTMLElement>('input[type="search"]')
      )?.focus();
  });

  // The search opens every row and section with a match; folding meanwhile lasts until the search text changes.
  const setCollapsedState = (key: string, collapse: boolean) =>
    searching
      ? setClosed((now) => withKey(now, key, collapse))
      : setHeld((now) => ({ ...now, collapsed: withKey(now.collapsed, key, collapse) }));
  // A double click shows the row and the rows above it before opening it.
  const reveal = (row: TreeRow) =>
    searching
      ? setClosed((now) => unfold(now, tree, row.info.key))
      : setHeld((now) => ({ ...now, collapsed: unfold(now.collapsed, tree, row.info.key) }));
  // A section a viewer's row holds open folds when the user says so, and then stays folded after the viewer moves on.
  const toggleFolded = (id: SectionId) => {
    if (searching) setClosed((now) => withKey(now, `section:${id}`, !now.has(`section:${id}`)));
    else if (folded.has(id) && !held.revealed.has(id)) setFolded((now) => withKey(now, id, false));
    else {
      setFolded((now) => withKey(now, id, true));
      setHeld((now) => ({ ...now, revealed: withKey(now.revealed, id, false) }));
    }
  };

  // The export of the viewer showing the row: an entry's own, or any entry of a video item.
  const exportOfRow = (row: TreeRow) =>
    exportOf(row.item, row.info.kind === "entry" ? (row.info.entry ?? undefined) : undefined);
  const menu = useTreeMenu(
    (key) => tree.find((row) => row.info.key === key),
    (row) => actions.menuOf(row, exportOfRow(row)),
    (row, id) => actions.choose(row, id, exportOfRow(row)),
  );

  return (
    <section
      ref={root}
      aria-label="Workspace items"
      className="flex min-h-list-least flex-1 flex-col gap-xs"
    >
      <div className="flex shrink-0 items-center gap-s px-m">
        <SearchField
          placeholder={search}
          query={{
            value: query,
            onChange: (text) => {
              setQuery(text);
              setClosed(NO_CLOSED);
            },
          }}
          className="min-w-search-least flex-1"
        />
        <MenuButton
          label="Sort"
          icon="arrow-up-down"
          alignEnd
          title="The order of the rows"
          entries={ORDERS.filter(([id]) => orders.includes(id)).map(([id, label]): MenuEntry => ({
            kind: "check",
            id,
            label,
          }))}
          checked={new Set([order])}
          onSelect={({ id }: MenuCommand) => setOrder(id as Order)}
        />
        <IconToggle
          icon="eye"
          label="Show hidden items"
          pressed={showHidden}
          onChange={setShowHidden}
        />
      </div>
      {noMatches && !library.matches.length && (
        <p className="m-0 px-m text-small text-muted">No matches</p>
      )}
      {problem && (
        <div className="px-m">
          <Refusal reason={problem} />
        </div>
      )}
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {sections.length === 0 && !library.matches.length && (
          <p className="m-0 px-m text-muted">{empty}</p>
        )}
        {sections.map(({ section, shown, out, unfolded }, index) => {
          if (shown.length === 0 && out === 0) return null;
          return (
            <section key={section.id} data-section={section.id} aria-label={section.title}>
              <SectionCaption
                heading={section.title}
                count={section.count}
                note={out ? `${out} filtered out` : undefined}
                mark={section.mark}
                fold={{ open: unfolded, onToggle: () => toggleFolded(section.id) }}
              />
              {unfolded && shown.length > 0 && (
                <TreeList
                  label={section.title}
                  prefix={`${prefix}-${section.id}`}
                  rows={placed[index]}
                  scroller={scroller}
                  current={onRow}
                  chords
                  onCurrent={setCurrent}
                  onMove={(to) => {
                    const start = walk.starts.get(section.id) ?? 0;
                    go(to === "first" ? 0 : to === "last" ? Number.MAX_SAFE_INTEGER : start + to);
                  }}
                  onFold={({ key }, collapse) => setCollapsedState(key, collapse)}
                  onCommand={({ row }, command, { side, pointer }) => {
                    if (command === "open") {
                      if (pointer) reveal(row);
                      void open(row, side);
                    } else if (command === "edit") editRow(row);
                    else if (command === "remove") removeRow(row);
                  }}
                  onButton={({ row }, id) => {
                    if (id === "start") void open(row);
                    else if (id === "stop") stop(row);
                    else toggleHidden(row);
                  }}
                  onMenu={({ key }, x, y, from) => menu.open(key, x, y, from)}
                  onGone={(focused) => {
                    if (focused) lost.current = section.id;
                  }}
                />
              )}
            </section>
          );
        })}
        {library.enabled && <OfflineLibrary library={library} scroller={scroller} />}
      </div>
      {dialogs}
      {menu.popup}
    </section>
  );
}
