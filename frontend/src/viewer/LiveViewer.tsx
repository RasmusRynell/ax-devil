import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ContentRef } from "../generated/api";
import { LiveBar, NoPicture } from "../live/LiveBar";
import { LiveSession } from "../live/session";
import { useReportStatus } from "../live/streamState";
import { connectWorker } from "../stream/connect";
import type { SnapshotSource } from "../playback/entitySnapshot";
import { FrameDisplay } from "../playback/FrameDisplay";
import { Status } from "../playback/VideoViewer";
import type { Connect } from "../stream/wire";
import { useAllowed, useFollowing, useSessionId, useStream } from "../session/session";
import type { ViewerProps } from "../viewers";
import { useLaneMatching, useLanePreferences } from "./useLanePreferences";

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
  const allowed = useAllowed();
  const following = useFollowing();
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
      snapshots={snapshots}
      actions={actions}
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
  const lanes = useLanePreferences(useLaneMatching(item));
  const [session, setSession] = useState<LiveSession | null>(null);

  useEffect(() => {
    const created = new LiveSession({
      ticket,
      release,
      connect,
      ...lanes.seeds(),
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
      lanes.keep(created);
      created.close();
    };
  }, [ticket, release, connect, lanes]);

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
