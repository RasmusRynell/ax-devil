import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ContentRef, LanePolicyWire } from "../generated/api";
import { LiveBar, NoPicture } from "../live/LiveBar";
import { LiveSession } from "../live/session";
import { useReportStatus } from "../live/streamState";
import type { LaneSettings } from "../lanes/contract";
import { connectWorker } from "../stream/connect";
import { FRESH_MEMORY, type InspectorMemory } from "../inspect/fields";
import { savedDefaults } from "../lanes/lanes";
import { LIVE_LANE_COMMANDS, laneContextEntries } from "../lanes/laneContextMenu";
import type { SnapshotSource } from "../playback/entitySnapshot";
import { FrameDisplay } from "../playback/FrameDisplay";
import { Status } from "../playback/VideoViewer";
import { useSharedViewport } from "../playback/sharedViewport";
import type { Connect } from "../stream/wire";
import {
  useAllowed,
  useCan,
  useCommand,
  useFollowing,
  useSessionId,
  useStream,
} from "../session/session";
import { useSettings } from "../client/settings";
import type { ViewerProps } from "../viewers";
import { NOTHING_HIDDEN } from "./hidden";

function Live({
  viewer,
  session,
  item,
  entry,
  name,
}: {
  session: LiveSession;
  viewer: number;
  item: string;
  /** The Content's id: a live video's one entry. */
  entry: string;
  name: string;
}) {
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useReportStatus(viewer, item, view);
  const { shortcuts } = useSettings();
  const allowed = useAllowed();
  const following = useFollowing();
  const { viewport, onViewport, onDrawn } = useSharedViewport(viewer);
  const [inspector, setInspector] = useState<InspectorMemory>(FRESH_MEMORY);
  const controllable = !following && allowed.view;
  // Following a presenter ends a pause of this window's own: the backend shows it the stream again.
  useEffect(() => {
    if (following) session.follow();
  }, [session, following]);
  const sessionId = useSessionId();
  const snapshots = useMemo<SnapshotSource | undefined>(
    () =>
      sessionId
        ? {
            sessionId,
            entry,
            revision: session.snapshotRevision,
            subscribe: (listener) => session.subscribeSnapshots(listener),
          }
        : undefined,
    [sessionId, entry, session],
  );
  const actions = useCallback(
    () => ({
      "play-pause": () => {
        if (!controllable) return;
        if (session.getSnapshot().paused) session.resume();
        else session.pause();
      },
    }),
    [session, controllable],
  );
  return (
    <FrameDisplay
      source={session}
      view={view}
      viewer={viewer}
      item={item}
      entry={entry}
      name={name}
      hidden={NOTHING_HIDDEN}
      live
      viewport={viewport}
      onViewport={onViewport}
      onDrawn={onDrawn}
      inspector={inspector}
      onInspector={setInspector}
      canSeek={false}
      log={session.events}
      snapshots={snapshots}
      actions={actions}
      menu={() => laneContextEntries(LIVE_LANE_COMMANDS, allowed, shortcuts, false, false)}
      bar={(tools) => (
        <LiveBar view={view} controls={session} disabled={!controllable} tools={tools} />
      )}
      waiting={<Status view={view} name={name} />}
      overlay={!view.shown && <NoPicture video={view.video} />}
    />
  );
}

/**
 * Shows a live stream: the video with the overlay's lane, where each feed stands, and the Events list. The stream
 * starts when this viewer opens and ends for good when it closes ("Stop" is closing the viewer): nothing connects to
 * the camera before. The lane's matching is kept in the workspace by its slot, as a recording's is.
 */
export function LiveVideoViewer({
  item,
  viewer,
  content,
  connect = connectWorker,
}: ViewerProps<"LiveVideo"> & { connect?: Connect }) {
  const key = useMemo<ContentRef>(
    () => ({ content: content.id, generation: content.generation, entry: content.id, viewer }),
    [content.id, content.generation, viewer],
  );
  const { ticket, release } = useStream(key);
  const command = useCommand();
  const changes = useCan("content");
  const { values } = useSettings();
  const [session, setSession] = useState<LiveSession | null>(null);
  // The lane settings of the stream that closed, which the next one's lane starts from.
  const priorLanes = useRef<readonly LaneSettings[]>([]);
  const defaultCatalog = useRef(values["overlays.default_catalog"]);
  defaultCatalog.current = values["overlays.default_catalog"];
  const saved = useRef(savedDefaults(values));
  saved.current = savedDefaults(values);
  const keepMatching = useCallback(
    (slot: string, policy: LanePolicyWire) =>
      void command({
        type: "content",
        command: { type: "setLaneMatching", item, slot, policy },
      }).catch(() => undefined),
    [command, item],
  );
  // The effect that creates the session reads this as it is then, and must not restart when it changes.
  const onPolicy = useRef<typeof keepMatching | undefined>(undefined);
  onPolicy.current = changes ? keepMatching : undefined;

  useEffect(() => {
    const created = new LiveSession({
      ticket,
      release,
      connect,
      lanes: priorLanes.current,
      defaultCatalog: () => (defaultCatalog.current as string) || null,
      savedDefaults: () => saved.current,
      onPolicy: (slot, policy) => onPolicy.current?.(slot, policy),
      frame: (callback) => {
        const handle = requestAnimationFrame(callback);
        return () => cancelAnimationFrame(handle);
      },
      after: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    });
    created.start();
    setSession(created);
    return () => {
      const lanes = created.laneSettings();
      if (lanes.length > 0) priorLanes.current = lanes;
      created.close();
    };
  }, [ticket, release, connect]);

  return (
    session && (
      <Live
        session={session}
        viewer={viewer}
        item={item}
        entry={content.id}
        name={content.display_name}
      />
    )
  );
}
