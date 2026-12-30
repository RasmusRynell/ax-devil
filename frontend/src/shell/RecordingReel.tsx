import { useLayoutEffect, useMemo, useRef, type KeyboardEvent, type RefObject } from "react";
import { Icon } from "../kit/Icon";
import { QUIET } from "../kit/look";
import type { Pictures } from "./OpenPanes";
import { recordings } from "./recordings";
import { RowMenuButton, SourcePicture } from "./SourcePicture";
import type { TreeRow, TreeSection } from "./treeModel";
import type { RowActions } from "./useRowActions";
import { useSpanWindow } from "./useSpanWindow";

function Match({ row, lanes }: { row: TreeRow; lanes: TreeRow[] }) {
  const { label, detail, location } = row.info;
  const context = [detail, location].filter(Boolean).join(" · ");
  return (
    <span className="flex w-full flex-col gap-xs px-s py-s text-small">
      <span className="truncate font-medium">{label}</span>
      {context && (
        <span className="truncate text-muted" title={context}>
          {context}
        </span>
      )}
      {lanes.map(({ info, comparison }) => (
        <span
          key={info.key}
          className="flex min-w-0 items-center gap-s text-muted"
          title={info.location ?? info.label}
        >
          <Icon name="layers" />
          <span className="truncate">{comparison ?? info.label}</span>
        </span>
      ))}
    </span>
  );
}

/** One scroll surface for the whole reel, including long playlists. Arrow keys move across virtual row boundaries. */
export function RecordingReel({
  sections,
  pictures,
  actions,
  query,
  showHidden,
  scroller,
  folded,
  onFold,
}: {
  sections: readonly TreeSection[];
  pictures: Pictures;
  actions: RowActions;
  query: string;
  folded: ReadonlySet<string>;
  onFold: (key: string, collapse: boolean) => void;
  showHidden: boolean;
  scroller: RefObject<HTMLDivElement | null>;
}) {
  const searching = Boolean(query.trim());
  const { opened, menu, session } = pictures;
  const rows = useMemo(
    () =>
      recordings(
        sections,
        new Set(opened.map(({ row }) => row.info.key)),
        showHidden,
        query,
        folded,
      ),
    [sections, opened, showHidden, query, folded],
  );
  const ids = useMemo(() => rows.map(({ row }) => row.info.key), [rows]);
  const { ref, start, end, before, after, reveal } = useSpanWindow(ids, scroller);
  const pending = useRef<number | null>(null);
  const focus = (index: number) =>
    ref.current?.querySelector<HTMLButtonElement>(`[data-index="${index}"] button`);
  useLayoutEffect(() => {
    if (pending.current === null) return;
    focus(pending.current)?.focus();
    pending.current = null;
  });
  const keyDown = (event: KeyboardEvent, row: TreeRow, index: number) => {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === "Delete") actions.removeRow(row);
    else if (event.key === "F2") actions.editRow(row);
    else {
      const to = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1 }[
        event.key
      ];
      if (to === undefined || !rows[to]) return;
      const button = focus(to);
      if (button) button.focus();
      else {
        pending.current = to;
        reveal(to);
      }
    }
    event.preventDefault();
  };

  return (
    <div ref={ref} style={{ paddingTop: before, paddingBottom: after }}>
      {rows.slice(start, end).map((part, at) => {
        const { row } = part;
        const { key, label } = row.info;
        const expanded = !folded.has(key);
        return (
          <div
            key={key}
            data-span={key}
            data-index={start + at}
            className="flow-root"
            onKeyDown={(event) => keyDown(event, row, start + at)}
          >
            {part.kind === "group" ? (
              <div
                className="mb-xs flex min-w-0 items-center"
                onContextMenu={(event) => {
                  event.preventDefault();
                  menu.open(
                    key,
                    event.clientX,
                    event.clientY,
                    event.currentTarget.querySelector("button") ?? event.currentTarget,
                  );
                }}
              >
                <button
                  type="button"
                  className={`${QUIET} min-w-0 flex-1 justify-start gap-s px-xs! text-small`}
                  aria-expanded={expanded}
                  title={label}
                  data-cursor-id={`row:${key}`}
                  onClick={() => onFold(key, expanded)}
                >
                  <Icon name={expanded ? "chevron-down" : "chevron-right"} className="text-muted" />
                  <span className="truncate">{label}</span>
                  <span className="ml-auto text-muted tabular-nums">{part.count}</span>
                </button>
                <RowMenuButton row={row} onMenu={menu.open} />
              </div>
            ) : (
              <SourcePicture
                row={row}
                session={session}
                onMenu={menu.open}
                match={searching ? <Match row={row} lanes={part.matches} /> : undefined}
                onShow={(side) => {
                  const existing = opened.find((pane) => pane.row.info.key === key);
                  if (existing && !side) pictures.focus(existing.id);
                  else void actions.open(row, side);
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
