import { useId, useMemo, useRef, useState } from "react";
import { SourceHeading } from "./SourceHeading";
import { isPluginCommand } from "../client/commands";
import { OpenPanes, type Pictures } from "./OpenPanes";
import type { RowActions } from "./useRowActions";
import type { MenuEntry } from "../kit/Menu";
import { ACTIONS, type Row, type RowAction, type SectionView } from "../live/rows";
import { useKept } from "../kit/keptState";
import { withKey } from "../kit/sets";
import { placeLive } from "./livePlaced";
import { useLiveTrack } from "./RevealShown";
import { TreeList } from "./tree/TreeList";
import { useTreeMenu } from "./tree/useTreeMenu";

type SectionId = SectionView["section"]["id"];

const NO_FOLDED: ReadonlySet<SectionId> = new Set();
const NO_COLLAPSED: ReadonlyMap<string, boolean> = new Map();

/** The menu of a row: its actions in order, with a line between the groups of them. */
const menuEntries = (row: Row, mayAct: boolean): MenuEntry[] =>
  row.menu.flatMap((action, at): MenuEntry[] => {
    const look = ACTIONS[action];
    const previous = at > 0 ? ACTIONS[row.menu[at - 1] as RowAction] : look;
    return [
      ...(previous.group !== look.group ? [{ kind: "separator" } as const] : []),
      {
        kind: "action",
        id: action,
        label: look.menu,
        tip: look.tip,
        // Looking and copying are for everyone; the rest changes the workspace.
        disabled: action !== "information" && action !== "copyAddress" && !mayAct,
      },
    ];
  });

interface Props {
  views: readonly SectionView[];
  /** Whether the search is on, which unfolds what it finds. */
  query: string;
  pictures: Pictures;
  actions: RowActions;
  mayAct: boolean;
  /** Enter or a double click on a row: start its stream, or bring its viewer to the front. */
  onOpen: (row: Row) => void;
  onRemove: (row: Row) => void;
  onAct: (row: Row, action: RowAction) => void;
}

/**
 * The Live view's sections: a caption each (a click on it folds it) over its rows. A click on a row opens its info
 * lines, closing the one open before. A section opens again for a search that finds something in it, and for a stream
 * that turns open until the stream closes or the user folds it.
 */
export function LiveTree({
  views,
  query,
  pictures,
  actions,
  mayAct,
  onOpen,
  onRemove,
  onAct,
}: Props) {
  const prefix = useId();
  const searching = Boolean(query.trim());
  const [folded, setFolded] = useKept("live:folded", NO_FOLDED);
  const [collapsed, setCollapsed] = useKept("live:collapsed", NO_COLLAPSED);
  // A new query mounts a new result list. Its folds never change the normal camera list.
  const [results, setResults] = useState(NO_COLLAPSED);
  const folds = searching ? results : collapsed;
  const [info, setInfo] = useState<string | null>(null);
  const [current, setCurrent] = useState<Partial<Record<SectionId, string>>>({});
  const scroller = useRef<HTMLDivElement>(null);

  const sections = useMemo(
    () =>
      views
        .filter(({ listed }) => listed)
        .map((view) => ({
          view,
          rows: placeLive(view.shown, { folded: folds, query, info, mayAct }),
        })),
    [views, folds, query, info, mayAct],
  );
  const source = (row: Row) =>
    row.subject.item &&
    actions.tree.find((entry) => entry.item === row.subject.item && entry.level === 1);
  const menu = useTreeMenu(
    (id) => sections.flatMap(({ rows }) => rows).find(({ key }) => key === id)?.row,
    (row) => {
      const item = source(row);
      const extras =
        item &&
        actions
          .menuOf(item, undefined)
          .filter(
            (entry) =>
              entry.kind === "action" && (isPluginCommand(entry.id) || entry.id === "copy-path"),
          );
      const entries = menuEntries(row, mayAct);
      if (extras && extras.length) entries.push({ kind: "separator" }, ...extras);
      return entries;
    },
    (row, id) => {
      const item = source(row);
      if (item && (isPluginCommand(id) || id === "copy-path")) actions.choose(item, id, undefined);
      else onAct(row, id as RowAction);
    },
  );

  // The sections a stream newly opened in has unfolded, which the window keeps up to date.
  const [track, setTrack] = useLiveTrack();

  const fold = (id: SectionId, close: boolean) => {
    if (searching) {
      setResults((now) => new Map(now).set(id, close));
      return;
    }
    setFolded((now) => withKey(now, id, close));
    setTrack((now) => ({
      ...now,
      revealed: new Set([...now.revealed].filter((other) => other !== id)),
    }));
  };
  const toggleInfo = (row: Row) =>
    setInfo((now) => (row.info.length === 0 ? now : now === row.id ? null : row.id));

  return (
    <div ref={scroller} className="mt-s flex min-h-0 flex-1 flex-col gap-s source-scroll">
      <OpenPanes key={String(searching)} pictures={pictures} searching={searching} />
      {sections.map(({ view: { section, shown, filteredOut }, rows }) => {
        const go = (to: number | "first" | "last") => {
          const index = to === "first" ? 0 : to === "last" ? rows.length - 1 : to;
          const next = rows[Math.max(0, Math.min(rows.length - 1, index))];
          if (next) setCurrent((now) => ({ ...now, [section.id]: next.key }));
        };
        const unfolded = searching
          ? !results.get(section.id)
          : !folded.has(section.id) || track.revealed.has(section.id);
        return (
          <section key={section.id} aria-label={section.title}>
            <SourceHeading
              cursor={`live:${section.id}`}
              label={section.title}
              count={
                searching || filteredOut
                  ? `${shown.length} / ${section.rows.length}`
                  : section.rows.length
              }
              lit={section.lit}
              expanded={unfolded}
              onToggle={() => fold(section.id, unfolded)}
            />
            {unfolded && section.rows.length === 0 && section.empty && !searching && (
              <p className="m-0 px-m pb-s text-small text-muted">{section.empty}</p>
            )}
            {unfolded && rows.length > 0 && (
              <TreeList
                compact
                label={section.title}
                prefix={`${prefix}-${section.id}`}
                rows={rows}
                scroller={scroller}
                current={current[section.id] ?? null}
                chords={false}
                onCurrent={(key) => setCurrent((now) => ({ ...now, [section.id]: key }))}
                onMove={go}
                // A section's tree starts on its first row again when it is drawn again.
                onGone={() => setCurrent((now) => ({ ...now, [section.id]: undefined }))}
                onFold={({ key }, collapse) =>
                  (searching ? setResults : setCollapsed)((now) => new Map(now).set(key, collapse))
                }
                onCommand={({ row }, command) => {
                  if (command === "open") onOpen(row);
                  else if (command === "info") toggleInfo(row);
                  else if (command === "remove") onRemove(row);
                  else onAct(row, command);
                }}
                onButton={({ row }, id) => {
                  const target = id === "stream" ? row.children[0] : row;
                  if (target?.action) onAct(target, target.action);
                }}
                onMenu={({ key }, x, y, tree) => menu.open(key, x, y, tree)}
              />
            )}
          </section>
        );
      })}
      {menu.popup}
    </div>
  );
}
