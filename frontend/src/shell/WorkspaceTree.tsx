import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "../kit/IconButton";
import { Refusal } from "../kit/Refusal";
import { withKey } from "../kit/sets";
import { SourceHeading } from "./SourceHeading";
import { useSession } from "../session/session";
import { OpenPanes, useSourcePanes } from "./OpenPanes";
import { RecordingReel } from "./RecordingReel";
import { SourceToolbar } from "./SourceToolbar";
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
import type { BuiltinView } from "./views";
import { placeWorkspace } from "./workspaceLook";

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
  const { tree, openKeys, powers, problem, dialogs, open, stop, toggleHidden, editRow, removeRow } =
    actions;
  // Pictures need the Files grant, which the backend checks too.
  const session = useSession().session?.id;
  const pictureSession = powers.host && session ? session : null;
  const panes = useSourcePanes(actions);
  const { menu } = panes;
  const [reelFolds, setReelFolds] = useKept("offline:groups", NO_CLOSED);
  const [thumbnails, setThumbnails] = useKept("offline:thumbnails", true);
  // What the user set up in this view stays while the window shows another view or hides the sidebar.
  const [showHidden, setShowHidden] = useKept(`${view}:showHidden`, false);
  const [query, setQuery] = useKept(`${view}:query`, "");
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

  const searching = query.trim() !== "";
  const folds = searching ? closed : thumbnails ? reelFolds : collapsed;
  const groups = useMemo(() => sectionsOf(tree, listed, order), [tree, listed, order]);
  const sections = useMemo(
    () =>
      groups.map((section) => {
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
    [groups, folds, showHidden, query, folded, held.revealed, closed, searching],
  );
  const noMatches =
    searching && sections.length > 0 && sections.every(({ shown, out }) => !shown.length && !out);
  const placed = useMemo(
    () =>
      thumbnails
        ? []
        : sections.map(({ shown }) =>
            placeWorkspace(shown, {
              collapsed: folds,
              open: openKeys,
              hides: powers.content,
              session: pictureSession,
            }),
          ),
    [thumbnails, sections, folds, openKeys, powers.content, pictureSession],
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
      : thumbnails
        ? setReelFolds((now) => withKey(now, key, collapse))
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

  return (
    <section ref={root} aria-label="Workspace items" className="flex min-h-0 flex-1 flex-col gap-s">
      <SourceToolbar
        placeholder={search}
        query={query}
        onQuery={(text) => {
          setQuery(text);
          setClosed(NO_CLOSED);
          if (scroller.current) scroller.current.scrollTop = 0;
        }}
        orders={ORDERS.filter(([id]) => orders.includes(id))}
        order={order}
        onOrder={setOrder}
        filters={[{ kind: "check", id: "hidden", label: "Show hidden items" }]}
        checked={showHidden ? ["hidden"] : []}
        filtered={showHidden}
        onFilter={() => setShowHidden(!showHidden)}
      />
      {noMatches && <p className="m-0 px-m text-small text-muted">No matches</p>}
      {problem && (
        <div className="px-m">
          <Refusal reason={problem} />
        </div>
      )}
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col source-scroll">
        <OpenPanes key={String(searching)} panes={panes} searching={searching} />
        <div className="mb-xs flex shrink-0 items-center gap-xs pl-s">
          <h2 className="mr-auto min-w-0 truncate text-aside font-semibold">Recordings</h2>
          <IconButton
            icon="grid-2x2"
            label="Thumbnails"
            data-cursor-id="recordings:thumbnails"
            aria-pressed={thumbnails}
            className="rounded-control aria-pressed:text-accent"
            onClick={() => setThumbnails(true)}
          />
          <IconButton
            icon="layout-list"
            label="List"
            data-cursor-id="recordings:list"
            aria-pressed={!thumbnails}
            className="rounded-control aria-pressed:text-accent"
            onClick={() => setThumbnails(false)}
          />
        </div>
        {sections.length === 0 && <p className="m-0 px-m text-muted">{empty}</p>}
        {thumbnails ? (
          <RecordingReel
            sections={groups}
            folded={folds}
            onFold={setCollapsedState}
            panes={panes}
            session={pictureSession}
            actions={actions}
            scroller={scroller}
            query={query}
            showHidden={showHidden}
          />
        ) : (
          sections.map(({ section, shown, out, unfolded }, index) => {
            if (shown.length === 0 && out === 0) return null;
            return (
              <section key={section.id} data-section={section.id} aria-label={section.title}>
                <SourceHeading
                  cursor={`offline:${section.id}`}
                  label={section.title}
                  count={section.count}
                  note={out ? `${out} hidden` : undefined}
                  expanded={unfolded}
                  onToggle={() => toggleFolded(section.id)}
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
          })
        )}
      </div>
      {dialogs}
      {menu.popup}
    </section>
  );
}
