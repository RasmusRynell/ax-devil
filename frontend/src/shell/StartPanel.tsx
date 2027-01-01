import type { RecentWorkspace } from "../generated/api";
import type { CommandId } from "../generated/settings";
import type { IconName } from "../kit/icons";
import { type Kind } from "../kit/look";
import { RowList } from "../kit/RowList";
import { useAllowed } from "../session/session";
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

/** Recent files with their locations in the workspace hub. */
export function RecentWorkspaces({ recents, onRun }: StartProps) {
  const allowed = useAllowed();
  if (!recents.length) return null;
  return (
    <RowList
      heading="Recent workspaces"
      rows={recents.map(({ path, name, folder, usedMs }) => ({
        id: `${RECENT_ID}${path}`,
        icon: "folder",
        label: recentLabel(name),
        subtitle: folder,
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
