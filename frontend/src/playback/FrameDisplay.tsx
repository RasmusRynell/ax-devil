import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { isPluginCommand } from "../client/commands";
import { useSettings } from "../client/settings";
import { choicesOf } from "../export/lanes";
import { FRESH_MEMORY, type FieldId, type InspectorMemory } from "../inspect/fields";
import { ContextMenu } from "../kit/ContextMenu";
import type { LaneDisplay, Selection } from "../lanes/contract";
import { comparisonNames } from "../lanes/comparisonNames";
import { useDifferences } from "../lanes/LaneMenuDiff";
import { bindReview, type FrameBookmarks } from "./frameReview";
import { useDifferenceNavigation, type Recording } from "./DifferenceNavigation";
import {
  comparisonCommand,
  comparisonEntries,
  HIDE_LANE,
  LANE_COMMANDS,
  laneContextEntries,
} from "../lanes/laneContextMenu";
import type { EventLog } from "../live/eventLog";
import { usePluginCommands } from "../plugins/listing";
import { RunCommandContext } from "../plugins/RunDialog";
import { useAllowed, useDoc, useFollowing, useOverlays, useOwnerSeat } from "../session/session";
import { MediaToolsPanel, type ObjectSource } from "../tools/MediaToolsPanel";
import { useMediaTools } from "../tools/useMediaTools";
import {
  checkedOf,
  PaneActiveContext,
  switching,
  useViewerActions,
  type ViewerActions,
} from "../viewer/actions";
import { NOTHING_HIDDEN, type Hidden } from "../viewer/hidden";
import { useLaneFocus } from "../viewer/laneFocus";
import { useViewerFocus } from "../viewer/paneFocus";
import { useSceneSource, type SceneFeed } from "../viewer/useSceneSource";
import type { SnapshotSource } from "./entitySnapshot";
import { allHidden, shownLanes } from "./laneCells";
import { useLaneFullscreen } from "./laneFullscreen";
import { LaneGrid } from "./LaneGrid";
import { ObjectLayer, type ObjectLayerHandle } from "./ObjectLayer";
import type { Geometry } from "./renderer";
import { useSharedViewport } from "./sharedViewport";
import { ViewerWarnings } from "./ViewerWarnings";
import type { TransportTools } from "./Transport";
import type { PlaybackView } from "./view";
import { FIT, ZOOM_STEP } from "./viewport";

/** What a frame display draws and asks: a recording's stream or a live session, each with its own clock. */
export type FrameSource = LaneDisplay &
  ObjectSource &
  SceneFeed & {
    subscribe(listener: () => void): () => void;
    getSnapshot(): PlaybackView;
    select(selection: Selection): void;
    showInspector(shown: boolean, pins?: readonly FieldId[]): void;
    /** A live session's kept events, which its Events list shows; only a live source has them, and its lanes are live. */
    events?: EventLog;
  };

/**
 * One viewer's pictures, whatever clock drives them: the lane grid with its context menu, zoom, lane fullscreen and
 * focus, the selected object's outline and the media tools, registered as a scene source while ready. The source's
 * own commands come in as `actions`, which the lane menu offers too, and its controls as `bar`; its overlays and
 * dialogs as `overlay` and `children`.
 */
export function FrameDisplay({
  source,
  recording,
  bookmarks,
  view,
  viewer,
  item,
  entry,
  name,
  title,
  hidden = NOTHING_HIDDEN,
  info = false,
  onHideLane,
  onShowLane,
  onCompareLane,
  onExport,
  snapshots,
  actions,
  bar,
  waiting,
  overlay,
  children,
}: {
  source: FrameSource;
  recording?: Recording;
  bookmarks?: FrameBookmarks;
  view: PlaybackView;
  viewer: number;
  item: string;
  entry: string;
  name: string;
  title?: string;
  hidden?: Hidden;
  info?: boolean;
  onHideLane?: (label: string) => void;
  onShowLane?: (label: string) => void;
  onCompareLane?: (change: NonNullable<ReturnType<typeof comparisonCommand>>) => void;
  onExport?: (lane: number) => void;
  snapshots?: SnapshotSource;
  /** The source's own commands, beside zoom, media tools and lane fullscreen; keep it stable. */
  actions: () => ViewerActions;
  /** The dock below the pictures, given the media tools and zoom state. */
  bar: (tools: TransportTools) => ReactNode;
  /** What shows until the source is ready. */
  waiting: ReactNode;
  /** Shown over the pictures while ready. */
  overlay?: ReactNode;
  children?: ReactNode;
}) {
  const { shortcuts } = useSettings();
  const allowed = useAllowed();
  const plugins = usePluginCommands();
  const runCommand = useContext(RunCommandContext);
  const log = source.events;
  const live = log !== undefined;
  const canSeek = allowed.view && !live;
  const { objectDetails, laneNames } = useOverlays();
  const items = useDoc()?.workspace.items;
  const comparisons = useMemo(
    () => comparisonNames(items?.find(({ id }) => id === item)?.recipe),
    [items, item],
  );
  const owner = useOwnerSeat();
  const inspectable = owner || objectDetails;
  const pane = useRef<HTMLDivElement>(null);
  const objects = useRef<ObjectLayerHandle>(null);
  const geometry = useRef<Geometry | null>(null);
  const [tools, setTools] = useState(false);
  // How the pictures are zoomed belongs to the viewer, so it stays across entries and reconnections; the Presenter View
  // shares it.
  const { viewport, onViewport, onDrawn } = useSharedViewport(viewer);
  // Pinned fields and folded groups follow the user from object to object, and from entry to entry.
  const [inspector, setInspector] = useState<InspectorMemory>(FRESH_MEMORY);
  // The media tools' pages, lists and width, kept while they are closed; the selected object is the page on top.
  const { outlined, pick, chooseLane, panel } = useMediaTools(source, objectDetails, tools, source);
  const shown = useMemo(() => shownLanes(view.lanes, hidden, entry), [view.lanes, hidden, entry]);
  const following = useFollowing();
  const diff = useDifferences(view.lanes, shown, following, comparisons);
  const navigation = useDifferenceNavigation(recording, view, diff, canSeek);
  const { comparison } = diff;
  const { runs, status, filter, failed } = navigation;
  const review = useCallback(
    (element: HTMLDivElement | null) => {
      if (element && recording && canSeek && !following)
        return bindReview(element, {
          recording,
          bookmarks,
          objectDetails,
          inspector: tools && objectDetails,
          comparison,
          runs,
          status,
          filter,
          failed,
        });
    },
    [
      recording,
      canSeek,
      following,
      bookmarks,
      comparison,
      runs,
      status,
      filter,
      failed,
      tools,
      objectDetails,
    ],
  );
  const fullscreen = useLaneFullscreen(pane, shown, source);
  const shownViewport = useRef(viewport);
  shownViewport.current = viewport;
  // A viewer that opens or is brought forward in the active pane takes the keyboard, so its shortcuts work at once;
  // one behind it leaves the keyboard and the active pane alone.
  const active = useContext(PaneActiveContext);
  useViewerFocus(viewer, active, pane);
  // A lane opened from the tree takes the keyboard: it is the lane the shortcuts and the lane menu act on.
  const labels = useMemo(() => view.lanes.map((lane) => lane.label), [view.lanes]);
  const { focus } = fullscreen;
  useLaneFocus(
    viewer,
    entry,
    labels,
    shown,
    active,
    useCallback(
      (lane: number) => {
        focus(lane);
        pane.current?.focus({ preventScroll: true });
      },
      [focus],
    ),
  );
  // The selected object's page is the one the media tools show, so its fields are asked for only while they are open.
  useEffect(
    () => source.showInspector(tools && objectDetails, inspector.pins),
    [source, tools, objectDetails, inspector.pins],
  );
  const ready = view.status === "ready";
  const bound = useSceneSource(source, viewer, item, entry, ready, owner && canSeek);
  const zoom = useCallback(
    (factor: number) => {
      const next = geometry.current?.zoomAt(shownViewport.current, factor);
      if (!onViewport || !next || next === shownViewport.current) return;
      shownViewport.current = next;
      onViewport(next);
    },
    [onViewport],
  );
  const hover = useCallback(
    (picked: Parameters<ObjectLayerHandle["hover"]>[0]) => objects.current?.hover(picked),
    [],
  );
  const drawn = useCallback(
    (next: Geometry) => {
      geometry.current = next;
      objects.current?.drawn(next);
      onDrawn(next);
    },
    [onDrawn],
  );
  // Opening the tools shows the lane the shortcuts act on.
  const toggleTools = useCallback(() => {
    if (!tools) {
      const lane = fullscreen.target();
      if (lane !== null) chooseLane(lane);
    }
    setTools((open) => !open);
  }, [tools, fullscreen.target, chooseLane]);
  const commands = useViewerActions(
    useMemo(
      () => ({
        ...actions(),
        ...navigation.actions,
        "zoom-in": () => zoom(ZOOM_STEP),
        "zoom-out": () => zoom(1 / ZOOM_STEP),
        "zoom-reset": () => onViewport?.(FIT),
        "media-tools": switching(toggleTools, tools),
        "lane-fullscreen": switching(fullscreen.toggle, fullscreen.solo !== null),
      }),
      [
        actions,
        navigation.actions,
        zoom,
        onViewport,
        toggleTools,
        tools,
        fullscreen.toggle,
        fullscreen.solo,
      ],
    ),
  );
  return (
    <div
      ref={pane}
      tabIndex={-1}
      data-popover-bounds=""
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-video-field text-video-fg outline-none @container"
      onKeyDown={(event) => {
        // An Escape a popup closed is spent, and in fullscreen Escape only leaves it.
        const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
        if (event.key === "Escape" && plain && !event.nativeEvent.defaultPrevented)
          if (!fullscreen.leave()) pick(null);
      }}
    >
      {ready ? (
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            ref={review}
            data-chrome-idle=""
            className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${tools ? "@max-tools:hidden" : ""}`}
          >
            {/* The first row has the same gap above it for the active picture as the rows below. */}
            <div data-popover-bounds="" className="relative mt-xs min-h-0 min-w-0 flex-1">
              <ContextMenu
                className="absolute inset-0"
                checked={new Set(checkedOf(commands))}
                entries={() => {
                  const lane = fullscreen.target();
                  const cold = choicesOf(view.lanes).find((choice) => choice.lane === lane)?.cold;
                  return laneContextEntries(
                    LANE_COMMANDS.filter((id) => id in commands),
                    allowed,
                    shortcuts,
                    onHideLane !== undefined,
                    !!cold,
                    live ? [] : plugins,
                    onCompareLane
                      ? comparisonEntries(
                          lane !== null && view.lanes.length > 1,
                          hidden.canRestore(entry),
                        )
                      : [],
                  );
                }}
                onSelect={({ id }) => {
                  const lane = fullscreen.target();
                  const label = lane === null ? undefined : view.lanes[lane];
                  const change = comparisonCommand(id, entry, label?.label ?? "");
                  if (change) {
                    onCompareLane?.(change);
                  } else if (id === HIDE_LANE) {
                    if (label) onHideLane?.(label.label);
                  } else if (id === "export-video" && lane !== null) onExport?.(lane);
                  else if (isPluginCommand(id)) runCommand(id, { item, entry, slot: label?.slot });
                  else commands[id]?.();
                }}
              >
                <LaneGrid
                  stream={source}
                  view={view}
                  name={name}
                  title={title}
                  bound={bound}
                  anchor={`frame:${item}`}
                  entry={entry}
                  hidden={hidden}
                  only={fullscreen.solo}
                  onFullscreen={
                    allowed.view
                      ? (lane) => {
                          focus(lane);
                          fullscreen.toggle();
                        }
                      : undefined
                  }
                  onContextLane={focus}
                  info={info}
                  live={live}
                  onHide={onHideLane}
                  onShow={onShowLane}
                  selected={fullscreen.selected}
                  onChoose={focus}
                  onExport={onExport}
                  onPoint={fullscreen.point}
                  onPick={fullscreen.pick}
                  viewport={viewport}
                  onViewport={onViewport}
                  objectDetails={objectDetails}
                  laneNames={laneNames}
                  comparisons={comparisons}
                  diff={recording ? { ...diff, filter: navigation.filter } : undefined}
                  onHover={hover}
                  onSelect={pick}
                  onDrawn={drawn}
                />
              </ContextMenu>
              <ObjectLayer
                selection={outlined ? view.selection : null}
                objectDetails={objectDetails}
                handle={objects}
                snapshots={snapshots}
              />
              {overlay}
            </div>
            {navigation.bar}
            {/* With every lane hidden there is nothing to play: no transport, so no pick or press outlives the lanes. */}
            {!allHidden(view.lanes, shown) &&
              bar({
                warnings: (
                  <ViewerWarnings video={view.warnings} lanes={view.lanes} names={comparisons} />
                ),
                open: tools,
                selected: outlined && view.selection != null,
                shortcuts,
                onToggle: toggleTools,
                zoom: {
                  factor: viewport.zoom,
                  onReset: onViewport ? () => onViewport(FIT) : undefined,
                },
              })}
          </div>
          {tools && (
            <MediaToolsPanel
              {...panel}
              source={source}
              view={view}
              canSeek={canSeek}
              selectable={objectDetails}
              inspectable={inspectable}
              log={log}
              memory={inspector}
              onMemory={setInspector}
              snapshots={snapshots}
              onClose={() => setTools(false)}
            />
          )}
        </div>
      ) : (
        waiting
      )}
      {children}
    </div>
  );
}
