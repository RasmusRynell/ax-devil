import { useMemo, useState } from "react";
import { useKept } from "../kit/keptState";
import { SourceHeading } from "./SourceHeading";
import { useCan, useSession, useSetView, useView } from "../session/session";
import { exportForPane, exportOf, useExportTargets } from "../viewer/exportTargets";
import { leaves } from "../viewer/layout";
import { focusViewer } from "../viewer/paneFocus";
import { activated } from "../viewer/placement";
import { useClosePanes, useHidden, useViewers } from "../viewer/useViewers";
import { paneRow } from "./rowPicture";
import { SourcePicture } from "./SourcePicture";
import { useTreeMenu } from "./tree/useTreeMenu";
import type { RowActions } from "./useRowActions";

/** Resolve once for both the Open section and the recordings left in the reel. */
export function usePictures(actions: RowActions) {
  const { viewers, active } = useViewers();
  const [layout] = useView("layout");
  const [shown] = useView("viewers");
  const hidden = useHidden();
  const setView = useSetView();
  const canView = useCan("view");
  const canClose = useCan("content");
  const closePanes = useClosePanes();
  const files = useCan("host");
  const session = useSession().session?.id;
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
    session: files && session ? session : null,
    opened,
    active: active?.id,
    menu: { open: menuFor(), forPane: menuFor, popup },
    focus,
    close: canClose ? (id: number) => closePanes([id]) : undefined,
  };
}

export type Pictures = ReturnType<typeof usePictures>;

/** One still per hosted media pane, even when two panes show the same recording. */
export function OpenPanes({ pictures, searching }: { pictures: Pictures; searching: boolean }) {
  const [folded, setFolded] = useKept("sources:openFolded", false);
  const [peek, setPeek] = useState(false);
  const { session, opened, active, menu, focus, close } = pictures;
  if (!opened.length) return null;
  const expanded = searching ? peek : !folded;
  const mixed =
    opened.some(({ row }) => row.itemKind === "live") &&
    opened.some(({ row }) => row.itemKind !== "live");
  return (
    <section aria-label="Open">
      <SourceHeading
        cursor="sources:open"
        label="Open"
        count={opened.length}
        expanded={expanded}
        onToggle={() => (searching ? setPeek(!peek) : setFolded(!folded))}
      />
      {expanded &&
        opened.map(({ row, id, pinned }) => (
          <SourcePicture
            key={id}
            row={row}
            session={session}
            onShow={() => focus(id)}
            onMenu={menu.forPane(id)}
            pane={{ id, active: id === active, pinned, mixed, onClose: close && (() => close(id)) }}
          />
        ))}
    </section>
  );
}
