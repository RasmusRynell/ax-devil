import { command, scopeOf, type Shortcuts } from "../client/commands";
import type { CommandId } from "../generated/settings";
import { OPEN, RecentWorkspaces, type StartProps } from "./StartPanel";
import { KeyChips } from "../kit/KeyChips";
import { RowList, type Row } from "../kit/RowList";
import { useAllowed } from "../session/session";
import { useSettings } from "../client/settings";

const CONFIGURE = ["keyboard-shortcuts", "settings"] as const;

const row = (id: CommandId, shortcuts: Shortcuts, allowed: boolean): Row => {
  const shortcut = shortcuts[id];
  return {
    id,
    label: command(id).label,
    title: command(id).label,
    disabled: !allowed,
    trailing: shortcut && (
      <span className="hidden @tools:contents">
        <KeyChips shortcut={shortcut} />
      </span>
    ),
  };
};

/** Workspace hub: entry points and shortcuts, then recently used workspaces. */
export function Welcome({ recents, onRun }: StartProps) {
  const allowed = useAllowed();
  const { shortcuts } = useSettings();
  return (
    <div
      className={`@container m-auto w-full p-l short:p-s ${recents.length ? "max-w-welcome" : "max-w-popover"}`}
    >
      <div className="grid min-w-0 grid-cols-1 gap-l short:grid-cols-2 short:gap-s @hub:grid-cols-2 @hub:gap-xl">
        <div className="@container min-w-0 rounded-popup border border-line bg-panel p-s short:row-span-2 short:p-0">
          <RowList
            heading="Workspace"
            rows={OPEN.map(([id, icon, kind]) => ({
              ...row(id, shortcuts, allowed[scopeOf(id)]),
              icon,
              kind,
            }))}
            onSelect={onRun}
          />
        </div>
        <div className="@container min-w-0 short:col-start-2 @hub:col-start-1">
          <RowList
            heading="Configure"
            rows={CONFIGURE.map((id) => row(id, shortcuts, allowed[scopeOf(id)]))}
            onSelect={onRun}
          />
        </div>
        {recents.length > 0 && (
          <div className="min-w-0 short:col-start-2 @hub:col-start-2 @hub:row-span-2 @hub:row-start-1">
            <RecentWorkspaces recents={recents} onRun={onRun} />
          </div>
        )}
      </div>
    </div>
  );
}
