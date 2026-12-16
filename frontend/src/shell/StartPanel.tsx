import type { RecentWorkspace } from "../generated/api";
import { command, scopeOf } from "../client/commands";
import type { CommandId } from "../generated/settings";
import { IconButton } from "../kit/IconButton";
import type { IconName } from "../kit/icons";
import { KIND, type Kind } from "../kit/look";
import { RowList } from "../kit/RowList";
import { useAllowed } from "../session/session";
import { useSettings } from "../client/settings";
import { RECENT_ID, recentLabel, usedOn } from "../client/recents";

export const OPEN: readonly [id: CommandId, icon: IconName, kind?: Kind][] = [
  ["open-workspace", "folder"],
  ["add-video", "square-play", "video"],
  ["add-live-stream", "video", "live"],
  ["add-playlist", "list-video", "playlist"],
];

export interface StartProps {
  recents: readonly RecentWorkspace[];
  onRun: (id: string) => void;
}

/** Recent files with their locations in the hub, and a compact list in the quick-start rail. */
export function RecentWorkspaces({
  recents,
  onRun,
  compact = false,
}: StartProps & { compact?: boolean }) {
  const allowed = useAllowed();
  if (!recents.length) return null;
  return (
    <RowList
      heading="Recent workspaces"
      rows={recents.map(({ path, name, folder, usedMs }) => ({
        id: `${RECENT_ID}${path}`,
        icon: "folder",
        label: recentLabel(name),
        subtitle: compact ? undefined : folder,
        title: path,
        disabled: !allowed.host,
        trailing: (
          <span className="shrink-0 text-small text-muted short:hidden">{usedOn(usedMs)}</span>
        ),
      }))}
      onSelect={onRun}
    />
  );
}

/** Quick access in the empty Workspace sidebar; recent workspaces live in the main Workspace Hub. */
export function StartPanel({
  onRun,
}: {
  recents?: readonly RecentWorkspace[];
  onRun: (id: string) => void;
}) {
  const allowed = useAllowed();
  const { shortcuts } = useSettings();
  return (
    <div className="flex flex-col gap-m">
      <div
        role="group"
        aria-label="Quick start"
        className="flex items-center gap-m border-b border-line px-s pb-s"
      >
        {OPEN.map(([id, icon, kind]) => (
          <IconButton
            key={id}
            icon={icon}
            label={command(id).label}
            shortcut={shortcuts[id]}
            data-cursor-id={`sidebar:${id}`}
            className={kind && allowed[scopeOf(id)] ? KIND[kind] : ""}
            disabled={!allowed[scopeOf(id)]}
            onClick={() => onRun(id)}
          />
        ))}
      </div>
      <p className="m-0 px-s text-small text-muted">
        Add a video, live stream, or playlist to populate this workspace.
      </p>
    </div>
  );
}
