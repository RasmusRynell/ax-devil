import { useMemo, useState } from "react";
import { Icon } from "../kit/Icon";
import { IconButton } from "../kit/IconButton";
import { useKept } from "../kit/keptState";
import { QUIET } from "../kit/look";
import { useCan, useSetView, useView } from "../session/session";
import { exportForPane, exportOf, useExportTargets } from "../viewer/exportTargets";
import { leaves } from "../viewer/layout";
import { focusViewer } from "../viewer/paneFocus";
import { activated } from "../viewer/placement";
import { useClosePanes, useHidden, useViewers } from "../viewer/useViewers";
import { paneRow } from "./rowPicture";
import { SourceHeading } from "./SourceHeading";
import { sourceMenu } from "./SourceMenu";
import { useTreeMenu } from "./tree/useTreeMenu";
import { tipOf } from "./treeModel";
import type { RowActions } from "./useRowActions";
import { iconOf } from "./workspaceLook";

/** Resolve the visible panes in layout order for both Open and the recordings left in the reel. */
export function useSourcePanes(actions: RowActions) {
  const { viewers, active } = useViewers();
  const [layout] = useView("layout");
  const [shown] = useView("viewers");
  const hidden = useHidden();
  const setView = useSetView();
  const canView = useCan("view");
  const closePanes = useClosePanes();
  const { tree } = actions;
  const opened = useMemo(
    () =>
      leaves(layout).flatMap((id) => {
        const viewer = viewers.find((candidate) => candidate.id === id);
        if (!viewer) return [];
        const row = paneRow(tree, viewer.item, hidden, shown[id]?.entry);
        return row ? [{ row, id, pinned: viewer.pinned }] : [];
      }),
    [layout, viewers, tree, hidden, shown],
  );

  useExportTargets();
  const { open, popup } = useTreeMenu(
    ({ key, viewer }: { key: string; viewer?: number }) => {
      if (viewer !== undefined) {
        const pane = opened.find((p) => p.id === viewer && p.row.info.key === key);
        if (!pane) return;
        return { row: pane.row, exporter: exportForPane(viewer, pane.row.info.entry) };
      }
      const row = tree.find((candidate) => candidate.info.key === key);
      if (!row) return;
      const entry = row.info.kind === "entry" ? (row.info.entry ?? undefined) : undefined;
      return { row, exporter: exportOf(row.item, entry) };
    },
    ({ row, exporter }) => actions.menuOf(row, exporter),
    ({ row, exporter }, id) => actions.choose(row, id, exporter),
  );
  const menuFor =
    (viewer?: number) => (key: string, x: number, y: number, from: HTMLElement | null) =>
      open({ key, viewer }, x, y, from);
  const focus = (id: number) => {
    if (!canView) return;
    setView((now) => activated(now, id));
    focusViewer(id);
  };
  return {
    opened,
    active: active?.id,
    menu: { open: menuFor(), forPane: menuFor, popup },
    focus,
    close: actions.powers.content ? (id: number) => closePanes([id]) : undefined,
  };
}

export type SourcePanes = ReturnType<typeof useSourcePanes>;

// Prefer the workspace's distinguishing detail. Two views of the very same source need their position instead.
function paneDetail(opened: SourcePanes["opened"], index: number) {
  const { label, detail } = opened[index].row.info;
  const others = opened.filter(({ row }, at) => at !== index && row.info.label === label);
  if (!others.length) return;
  return detail && others.every(({ row }) => row.info.detail !== detail)
    ? detail
    : `Pane ${index + 1}`;
}

function PaneRow({ panes, index }: { panes: SourcePanes; index: number }) {
  const { opened, active, focus, menu, close } = panes;
  const { id, row, pinned } = opened[index];
  const { key, label, status, warnings } = row.info;
  const detail = paneDetail(opened, index);
  const name = detail ? `${label}, ${detail}` : label;
  const mark = iconOf(row);
  const current = id === active;
  const pending = status.status === "Pending";
  const controls = sourceMenu(key, menu.forPane(id));
  return (
    <div
      data-cursor-id={`open:${id}`}
      className={`group/open relative flex h-header min-w-0 items-center rounded-control ${current ? "bg-canvas-accent/15 hover:bg-canvas-accent/20 before:pointer-events-none before:absolute before:inset-y-s before:left-0 before:w-xs before:rounded-control before:bg-canvas-accent" : "hover:bg-hover"}`}
      {...controls.events}
    >
      <button
        type="button"
        title={tipOf(row, true)}
        aria-label={`Focus ${name}`}
        aria-description={pinned ? "Pinned" : undefined}
        aria-current={current}
        aria-disabled={pending || undefined}
        className={`${QUIET} h-full min-w-0 flex-1 justify-start gap-s! pr-0! pl-s! text-aside enabled:hover:bg-transparent! aria-current:font-medium`}
        onClick={() => {
          if (!pending) focus(id);
        }}
      >
        <Icon name={mark.icon} className={mark.className} />
        <span className="flex min-w-0 items-center gap-s">
          <span className="min-w-0 truncate">{label}</span>
          {detail && (
            <span className="max-w-1/2 shrink-0 truncate text-small text-muted">{detail}</span>
          )}
          {warnings.length > 0 && <Icon name="triangle-alert" className="text-caution" />}
          {pinned && <Icon name="pin-filled" className="size-(--text-small)! text-muted" />}
        </span>
      </button>
      {/* Keep the buttons focusable while the menu has focus so Escape can return to its trigger. */}
      <div className="flex w-0 shrink-0 items-center overflow-clip group-hover/open:w-auto group-focus-within/open:w-auto [@media(hover:none)]:w-auto">
        {controls.trigger(name)}
        {close && (
          <IconButton
            icon="x"
            label={`Close ${name}`}
            className="rounded-control"
            onClick={() => close(id)}
          />
        )}
      </div>
    </div>
  );
}

/** One row per hosted media pane, even when two panes show the same recording. */
export function OpenPanes({ panes, searching }: { panes: SourcePanes; searching: boolean }) {
  const [folded, setFolded] = useKept("sources:openFolded", false);
  const [peek, setPeek] = useState(false);
  const { opened } = panes;
  if (!opened.length) return null;
  const expanded = searching ? peek : !folded;
  return (
    <section aria-label="Open" className="shrink-0 pb-s">
      <SourceHeading
        cursor="sources:open"
        label="Open"
        count={opened.length}
        expanded={expanded}
        onToggle={() => (searching ? setPeek(!peek) : setFolded(!folded))}
      />
      {expanded && opened.map(({ id }, index) => <PaneRow key={id} panes={panes} index={index} />)}
    </section>
  );
}
