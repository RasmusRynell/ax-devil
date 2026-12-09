import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSettings } from "../client/settings";
import { basisOf } from "../lanes/lanes";
import { useAllowed, useDoc, useOwnerSeat } from "../session/session";
import { useBoundViewer, type BoundViewer } from "../viewer/bound";
import { subscribeSceneSources } from "../viewer/sceneSources";
import { useViewers } from "../viewer/useViewers";
import { createBus, onFrameLoad, type Bus } from "./bus";
import type { BusLane } from "./busProtocol";
import type { PluginView } from "./listing";
import { useBusHost } from "./useBusHost";

type Rect = { x: number; y: number; width: number; height: number };

const unchanging = () => () => {};
const noSnapshot = () => undefined;
const noCapture = () => {};

function useTheme(): "light" | "dark" {
  const preference = useSettings().values["ui.theme"];
  if (preference === "light" || preference === "dark") return preference;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * A plugin view in a sandboxed frame, bound to the viewer `target` (none: no viewer). The frame's first load gets the
 * bus's port; a view that loads another page loses it and is not shown again. `capture` is whether the view has the
 * pointer, which `viewer.set` changes through `onCapture`; `picture` is the video's rectangle in the frame.
 */
export function PluginFrame({
  view,
  target,
  capture = false,
  onCapture = noCapture,
  picture,
}: {
  view: PluginView;
  target: BoundViewer | undefined;
  capture?: boolean;
  onCapture?: (capture: boolean) => void;
  picture?: Rect;
}) {
  const host = useBusHost(target, capture, onCapture);
  const theme = useTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const [bus, setBus] = useState<Bus | null>(null);
  const [left, setLeft] = useState(false);
  const stream = target?.stream;
  const playing = useSyncExternalStore(
    stream ? stream.subscribe : unchanging,
    stream ? stream.getSnapshot : noSnapshot,
  );
  // One handler for the frame's life: its first load is the one that gets the port.
  const [load] = useState(() =>
    onFrameLoad(
      () => {
        const made = createBus(view, host);
        setBus(made);
        return made;
      },
      (port) => frame.current?.contentWindow?.postMessage("ax-devil", "*", [port]),
      () => {
        setBus(null);
        setLeft(true);
      },
    ),
  );
  useEffect(() => () => bus?.close(), [bus]);

  const lanes = useMemo<BusLane[]>(
    () =>
      (playing?.lanes ?? []).map((lane) => ({
        slot: lane.slot,
        label: lane.label,
        basis: basisOf(lane) ?? null,
        complete:
          lane.status === "plain" ||
          (lane.status.status === "Ready" && lane.status.ingest.state === "Complete"),
      })),
    [playing?.lanes],
  );
  const picked = playing?.selection;
  const entity = picked?.entity;
  const selection = useMemo(
    () => (picked && entity ? { slot: playing.lanes[picked.lane]?.slot ?? "", entity } : null),
    // The selection is its lane and entity; the snapshot around it changes with every frame.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [picked?.lane, entity],
  );
  const doc = useDoc();
  const workspaceEpoch = doc?.workspace.epoch ?? 0;
  const viewState = doc?.workspace.view_state?.[view.plugin];
  const stateJson = useMemo(() => JSON.stringify(viewState ?? {}), [viewState]);
  const state = useMemo(() => JSON.parse(stateJson) as Record<string, unknown>, [stateJson]);
  const settingsJson = useMemo(() => JSON.stringify(view.settings), [view.settings]);
  const settings = useMemo(
    () => JSON.parse(settingsJson) as Record<string, unknown>,
    [settingsJson],
  );
  const ownerSeat = useOwnerSeat();
  const allowed = useAllowed();
  const readonly = !ownerSeat;
  const canControlView = allowed.view;
  const viewer = target?.viewer ?? null;
  const item = target?.item ?? null;
  const entry = target?.entry ?? null;
  useEffect(() => {
    bus?.rebind({
      viewer,
      item,
      entry,
      lanes,
      selection,
      theme,
      video: picture && { ...picture },
      workspaceEpoch,
      settings,
      state,
      readonly,
      canControlView,
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [
    bus,
    viewer,
    item,
    entry,
    lanes,
    selection,
    theme,
    picture?.x,
    picture?.y,
    picture?.width,
    picture?.height,
    workspaceEpoch,
    settings,
    state,
    readonly,
    canControlView,
  ]);
  const frameNow = playing?.playhead;
  const timeUs = playing?.shown?.timestampUs ?? null;
  const isPlaying = playing?.playing ?? false;
  useEffect(() => {
    if (bus && frameNow !== undefined)
      bus.playhead({ frame: frameNow, timeUs, playing: isPlaying });
  }, [bus, frameNow, timeUs, isPlaying]);

  const workspaceItems = doc?.workspace.items;
  useEffect(() => {
    if (!bus) return;
    const push = () => bus.sources(host.listSources());
    push();
    return subscribeSceneSources(push);
  }, [bus, host, workspaceItems]);

  if (left)
    return (
      <p role="status" className="p-m text-muted">
        View left its page
      </p>
    );
  return (
    <iframe
      ref={frame}
      title={view.view.title}
      sandbox="allow-scripts"
      src={view.view.url}
      onLoad={load}
      className="size-full border-0"
    />
  );
}

/** A sidebar plugin view, bound to the viewer in front. */
export function SidebarFrame({ view }: { view: PluginView }) {
  const { active } = useViewers();
  const target = useBoundViewer(active?.id);
  return <PluginFrame key={view.view.url} view={view} target={target} />;
}

/**
 * A plugin view over one lane's picture, inside the lane's cell: it takes no pointer until it asks with
 * `viewer.set {capture: true}`, and Escape gives the pointer back. `cell` and `picture` are in the lane grid's coordinates.
 */
export function VideoLayer({
  view,
  target,
  cell,
  picture,
}: {
  view: PluginView;
  target: BoundViewer;
  cell: Rect;
  picture: Rect;
}) {
  const [capture, setCapture] = useState(false);
  useEffect(() => {
    if (!capture) return;
    const release = (event: KeyboardEvent) => event.key === "Escape" && setCapture(false);
    document.addEventListener("keydown", release);
    return () => document.removeEventListener("keydown", release);
  }, [capture]);
  return (
    <div
      className={`absolute ${capture ? "" : "pointer-events-none"}`}
      style={{ left: cell.x, top: cell.y, width: cell.width, height: cell.height }}
    >
      <PluginFrame
        key={view.view.url}
        view={view}
        target={target}
        capture={capture}
        onCapture={setCapture}
        picture={{
          x: picture.x - cell.x,
          y: picture.y - cell.y,
          width: picture.width,
          height: picture.height,
        }}
      />
    </div>
  );
}
