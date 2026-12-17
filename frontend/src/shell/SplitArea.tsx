import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { reasonOf } from "../client/errors";
import type { ItemState } from "../generated/api";
import { useCan, useSetView, useView } from "../session/session";
import { PaneBudget } from "../playback/budget";
import { Banner } from "../kit/Banner";
import { PluginMountHost } from "../plugins/mounts";
import { usePluginRegistry } from "../plugins/registry";
import { viewerFor } from "../viewers";
import {
  extent,
  prune,
  rects,
  resize,
  seams,
  type PaneKey,
  type Path,
  type Size,
} from "../viewer/layout";
import { activated, closePlugin, moved, pinned, resized } from "../viewer/placement";
import { Pane } from "../viewer/Pane";
import { useHeaderFailure } from "./headerFailure";
import { PaneMenu, type PaneMenuAt } from "./PaneMenu";
import { entriesOf, shownEntry } from "../viewer/shownEntry";
import { ReloadFailed, ReloadOffer } from "../viewer/ReloadOffer";
import { Seam } from "../viewer/Seam";
import { useClosePanes, useHidden, useViewers, type Viewer } from "../viewer/useViewers";

/** What shows for an item whose viewer is not ready: it is resolving, or it failed with a reason. */
function ItemStatus({ item }: { item: ItemState }) {
  const { resolution } = item;
  if (resolution.status === "Failed")
    return (
      <div role="alert" className="m-auto flex max-w-full flex-col gap-s p-xl text-center">
        <p className="m-0 font-semibold break-words">{reasonOf(resolution)}</p>
        {resolution.location && (
          <p className="m-0 text-small break-all text-muted">{resolution.location}</p>
        )}
      </div>
    );
  return (
    <p role="status" aria-busy="true" className="m-auto p-xl text-muted">
      Opening {item.label}…
    </p>
  );
}

/**
 * The content of one pane. `dismissed` is the reload offers the user took down, by item and generation; the area
 * keeps it across panes. It renders only for its own props, so a seam being dragged does not redraw the viewers.
 */
const PaneContent = memo(function PaneContent({
  viewer,
  dismissed,
  onDismiss,
}: {
  viewer: Viewer;
  dismissed: Readonly<Record<string, number>>;
  onDismiss: (offer: string, count: number) => void;
}) {
  const { item } = viewer;
  const [views] = useView("viewers");
  const hidden = useHidden();
  const { resolution } = item;
  if (resolution.status !== "Resolved") return <ItemStatus item={item} />;
  const { content } = resolution;
  const Viewer = viewerFor(content);
  // A reload is a new generation, whose changes count from none again.
  const entry = shownEntry(entriesOf(content), hidden, views[viewer.id]?.entry)?.id;
  const offer = `${item.id}.${content.generation}.${entry ?? "item"}`;
  const revision =
    content.kind === "Playlist"
      ? entry
        ? (item.changes?.entries[entry] ?? 0)
        : 0
      : (item.changes?.item ?? 0);
  // A new generation replaces the stream inside the mounted viewer so its playhead and lane preferences carry over.
  return (
    <>
      <ReloadOffer
        item={item.id}
        changed={revision}
        dismissed={dismissed[offer] ?? 0}
        onDismiss={(count) => onDismiss(offer, count)}
      />
      <ReloadFailed
        failure={item.reload_failure}
        dismissed={dismissed[`${item.id}.${content.generation}.failed`] ?? 0}
        onDismiss={(attempt) => onDismiss(`${item.id}.${content.generation}.failed`, attempt)}
      />
      <Viewer
        key={`${viewer.id}.${content.id}`}
        item={item.id}
        viewer={viewer.id}
        content={content}
      />
    </>
  );
});

/** The size of the element in CSS pixels, kept as it resizes. */
function useSize(): [Size, RefObject<HTMLDivElement | null>] {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => {
      // Less the scroll bars, which take room the panes cannot have, and rounded down: an area a fraction of a pixel
      // wider than the room it has would scroll for that fraction (a window of odd size at 200% zoom has half pixels).
      const box = element.getBoundingClientRect();
      const [w, h] = [
        Math.floor(box.width - (element.offsetWidth - element.clientWidth)),
        Math.floor(box.height - (element.offsetHeight - element.clientHeight)),
      ];
      // Keeping the last non-zero size while hidden (e.g. narrow screen with sidebar open) prevents panes from unmounting.
      if (w === 0 && h === 0) return;
      setSize((now) => (now.w === w && now.h === h ? now : { w, h }));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    // [AI] Not flushed inside the observer: that sets off "ResizeObserver loop" errors, and the panes trail the area by
    // a frame instead, which a script that reads geometry right after a resize waits out (`setView` in the smoke test).
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [size, ref];
}

/**
 * The central area while viewers or main plugin mounts are open: a pane for each, laid out as the window's view says.
 * The panes are siblings, each placed from the rectangle its place in the layout gives it, never nested like the
 * layout: a pane that moves or is split keeps its place in the document, so its viewer or plugin mount neither
 * remounts nor restarts. A seam shows a share while it is dragged and the view takes it when the drag ends. Panes
 * never get less than their least size: an area too small for them scrolls. Video panes share the window's frame
 * memory equally.
 */
export function SplitArea({
  onClosePlugin,
}: {
  /** Called when a plugin pane's close button is pressed; defaults to removing it from the layout. */
  onClosePlugin?: (id: string) => void;
} = {}) {
  const { viewers, active } = useViewers();
  const { main: mainMounts } = usePluginRegistry();
  const [layout] = useView("layout");
  const setView = useSetView();
  const closePanes = useClosePanes();
  const mayArrange = useCan("view");
  const mayClose = useCan("content");
  const [dismissed, setDismissed] = useState<Readonly<Record<string, number>>>({});
  const dismiss = useCallback(
    (offer: string, count: number) => setDismissed((now) => ({ ...now, [offer]: count })),
    [],
  );
  const [size, area] = useSize();
  const [dragging, setDragging] = useState<{ path: Path; share: number } | null>(null);
  const dragged = useRef<PaneKey | null>(null);
  const [menu, setMenu] = useState<PaneMenuAt | null>(null);
  const [shownViews] = useView("viewers");
  const { failure, begin, clear } = useHeaderFailure(viewers, shownViews, useHidden());

  const keep = useCallback(
    (key: PaneKey) =>
      typeof key === "number"
        ? viewers.some((viewer) => viewer.id === key)
        : mainMounts.some((mount) => mount.fullId === key),
    [viewers, mainMounts],
  );
  const placed = useMemo(() => prune(layout, keep), [layout, keep]);
  const shown = placed && dragging ? resize(placed, dragging.path, dragging.share) : placed;
  const boxes = useMemo(() => rects(shown, size), [shown, size]);
  const bars = useMemo(() => seams(shown, size), [shown, size]);
  const viewerCount = viewers.filter((viewer) => boxes.has(viewer.id)).length;

  const onResize = (path: Path, share: number, final: boolean) => {
    if (!final) return setDragging({ path, share });
    setDragging(null);
    setView((now) => resized(now, path, share, keep));
  };
  const closeMount = (id: string) =>
    onClosePlugin ? onClosePlugin(id) : setView((now) => closePlugin(now, id));

  const room = extent(shown, size);
  return (
    <div ref={area} className="h-full min-h-0 w-full min-w-0 flex-1 overflow-auto">
      <PaneBudget panes={viewerCount}>
        <div className="relative" style={{ width: room.w, height: room.h }}>
          {viewers.map((viewer) => {
            const box = boxes.get(viewer.id);
            return (
              box && (
                <Pane
                  key={viewer.id}
                  paneKey={viewer.id}
                  title={viewer.item.label}
                  pinned={viewer.pinned}
                  active={viewer.id === active?.id}
                  rect={box}
                  canPin={mayArrange}
                  canClose={mayClose}
                  dragged={dragged}
                  onActivate={() => setView((now) => activated(now, viewer.id))}
                  onPin={(pin) => setView((now) => pinned(now, viewer.id, pin))}
                  onClose={() => closePanes([viewer.id])}
                  onDrop={(source, side) => setView((now) => moved(now, source, viewer.id, side))}
                  onMenu={(x, y) => {
                    clear();
                    setMenu({ viewer: viewer.id, item: viewer.item.id, x, y });
                  }}
                  notice={
                    failure?.viewer === viewer.id && (
                      // At most two lines, the whole text its tooltip, within the area's visible width (so Dismiss is
                      // reachable in a pane wider than the window) and above the viewer's own controls.
                      <div
                        className="relative z-10 min-w-0 shrink-0"
                        style={{ maxWidth: size.w }}
                        title={failure.message}
                      >
                        <Banner role="alert" onDismiss={clear}>
                          <span className="line-clamp-2 break-words">{failure.message}</span>
                        </Banner>
                      </div>
                    )
                  }
                >
                  <PaneContent viewer={viewer} dismissed={dismissed} onDismiss={dismiss} />
                </Pane>
              )
            );
          })}
          {mainMounts.map((mount) => {
            const box = boxes.get(mount.fullId);
            return (
              box && (
                <Pane
                  key={mount.fullId}
                  paneKey={mount.fullId}
                  title={mount.title}
                  rect={box}
                  canClose={mayArrange}
                  dragged={dragged}
                  onClose={() => closeMount(mount.fullId)}
                  onDrop={(source, side) =>
                    setView((now) => moved(now, source, mount.fullId, side))
                  }
                >
                  <div className="min-h-0 flex-1 bg-panel">
                    <PluginMountHost key={mount.fullId} name={mount.fullId} render={mount.render} />
                  </div>
                </Pane>
              )
            );
          })}
          {bars.map((seam) => (
            <Seam key={seam.path.join("")} seam={seam} onResize={onResize} />
          ))}
          <PaneMenu at={menu} onClose={() => setMenu(null)} onAction={begin} />
        </div>
      </PaneBudget>
    </div>
  );
}
