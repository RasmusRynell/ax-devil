import type { MenuCommand } from "../kit/Menu";
import { useSettings } from "../client/settings";
import { EditableLabel } from "../kit/EditableLabel";
import { IconButton } from "../kit/IconButton";
import { useCan, useDoc, useRenameWorkspace } from "../session/session";
import "../client/windowBridge";
import { MenuBar } from "./MenuBar";
import { AgentControl } from "./AgentControl";
import { useAccess } from "../client/access";
import { ShareControl } from "./ShareControl";
import { UNTITLED, useWindowTitle } from "./useWindowTitle";
import { useTitleDrag } from "./useTitleDrag";
import { WindowControls } from "./WindowControls";

interface Props {
  checked: ReadonlySet<string>;
  activeMain: ReadonlySet<string>;
  onMain: (id: string) => void;
  onRun: (id: string) => void;
  /** The commands that do something today; the menus show only these. */
  wired: ReadonlySet<string>;
  onSelect: (command: MenuCommand) => void;
  /** Starts sharing the window's Session and shows the Sessions view. */
  onStartSharing: () => void;
}

/** The workspace title edits the same document the window names. Its adjacent empty space stays draggable. */
export function TitleBar({ onStartSharing, onRun, ...menu }: Props) {
  const { manual, ...drag } = useTitleDrag();
  const agent = useAccess().owner && window.axDevilWindow?.agent;
  const workspace = useDoc()?.workspace;
  useWindowTitle(workspace);
  const rename = useRenameWorkspace();
  const canEdit = useCan("content");
  const canView = useCan("view");
  const { shortcuts } = useSettings();
  const name = workspace?.name ?? UNTITLED;
  const tooltip = workspace?.file ? `${name}\n${workspace.file}` : name;
  return (
    <header
      data-cursor-region="titleBar"
      className={`@container/title grid h-bar shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,max-content)_minmax(max-content,1fr)] items-center border-b border-line bg-panel ${manual ? "[-webkit-app-region:no-drag]" : "[-webkit-app-region:drag]"}`}
      {...drag}
    >
      <div className="flex h-full items-center pl-s">
        <IconButton
          data-cursor-id="title:sidebar"
          icon="panel-left"
          label="Sidebar"
          shortcut={shortcuts.sidebar}
          disabled={!canView}
          aria-pressed={menu.checked.has("sidebar")}
          className="rounded-control [-webkit-app-region:no-drag] aria-pressed:text-accent"
          onClick={() => onRun("sidebar")}
        />
        <span
          data-cursor-id="title:name"
          className="hidden pl-s font-semibold whitespace-nowrap md:inline"
        >
          ax-devil
        </span>
        <MenuBar {...menu} />
        <div data-cursor-id="title:drag" className="h-full min-w-m flex-1" />
      </div>
      <div
        key={workspace?.epoch}
        data-cursor-id="title:workspace"
        className="flex min-w-0 max-w-field-wide items-center justify-center gap-s px-xs font-semibold [-webkit-app-region:no-drag]"
      >
        {workspace?.modified && (
          <span
            role="img"
            aria-label="Unsaved changes"
            title="Unsaved changes"
            className="size-m shrink-0 rounded-full bg-accent"
          />
        )}
        {workspace && canEdit ? (
          <EditableLabel
            value={name}
            tooltip={tooltip}
            label="Workspace name"
            onEdit={rename.edit}
            onDone={rename.done}
          />
        ) : (
          <span title={tooltip} className="truncate">
            {name}
          </span>
        )}
      </div>
      <div className="flex h-full items-center">
        <div data-cursor-id="title:drag-end" className="h-full min-w-m flex-1" />
        {agent && <AgentControl bridge={agent} />}
        <ShareControl onStartSharing={onStartSharing} />
        <IconButton
          label="Settings"
          icon="settings"
          data-cursor-id="title:settings"
          shortcut={shortcuts.settings}
          className="mr-s rounded-control [-webkit-app-region:no-drag]"
          onClick={() => onRun("settings")}
        />
        <WindowControls />
      </div>
    </header>
  );
}
