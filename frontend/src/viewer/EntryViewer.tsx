import { useCallback } from "react";
import type { ContentInfo, EntryInfo } from "../generated/api";
import { useCan, useCommand } from "../session/session";
import type { PreparedEntry } from "../playback/nextEntry";
import { VideoViewer } from "../playback/VideoViewer";
import type { ViewerProps } from "../viewers";
import type { Hidden } from "./hidden";
import { useLaneMatching } from "./useLanePreferences";
import { useHidden } from "./useViewers";

/**
 * Plays one entry of an item's Content with what the workspace says about it: the lanes the user hid are left out,
 * and a seat that may change the workspace can hide a lane from the lane's own menu and its matching is kept in the
 * item's recipe.
 */
export function EntryViewer({
  item,
  viewer,
  content,
  entry,
  next,
  selection,
}: {
  item: string;
  viewer: number;
  content: Pick<ContentInfo, "id" | "generation" | "display_name">;
  entry: EntryInfo;
  /** The entry a playlist steps to from this one, for the backend to prepare. */
  next?: PreparedEntry | null;
  /** A playlist's temporary visibility replaces the workspace choices without editing them. */
  selection?: { hidden: Hidden; hide?: (label: string) => void; show?: (label: string) => void };
}) {
  const hidden = useHidden();
  const command = useCommand();
  const changes = useCan("content");
  const setHidden = useCallback(
    (lane: string, hidden: boolean) =>
      // A refused hide leaves the lane on screen, which says so.
      void command({
        type: "content",
        command: { type: "setHidden", target: { entry: entry.id, lane }, hidden },
      }).catch(() => undefined),
    [command, entry.id],
  );
  return (
    <VideoViewer
      item={item}
      viewer={viewer}
      content={content}
      entry={entry}
      next={next}
      hidden={selection?.hidden ?? hidden}
      onHideLane={
        selection ? selection.hide : changes ? (lane) => setHidden(lane, true) : undefined
      }
      onShowLane={
        selection ? selection.show : changes ? (lane) => setHidden(lane, false) : undefined
      }
      onCompareLane={
        !selection && changes
          ? (change) => void command({ type: "content", command: change }).catch(() => undefined)
          : undefined
      }
      onLaneMatching={useLaneMatching(item)}
    />
  );
}

/** The viewer of one video: its one entry. */
export function SeekableVideoViewer({ item, viewer, content }: ViewerProps<"SeekableVideo">) {
  return <EntryViewer item={item} viewer={viewer} content={content} entry={content.entry} />;
}
