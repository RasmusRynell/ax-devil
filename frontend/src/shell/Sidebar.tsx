import { useMemo, type CSSProperties } from "react";
import { BookmarksView } from "../bookmarks/BookmarksView";
import { countOf } from "../bookmarks/groups";
import { command, scopeOf } from "../client/commands";
import type { RecentWorkspace, SidebarView } from "../generated/api";
import type { CommandId } from "../generated/settings";
import type { AddSeed } from "../live/cameras";
import { MenuButton } from "../kit/Button";
import type { MenuEntry } from "../kit/Menu";
import { ViewPanel } from "../kit/ViewPanel";
import {
  useAllowed,
  useCan,
  useDoc,
  useOwnerSeat,
  useParticipants,
  useRenameWorkspace,
  useSession,
  useView,
} from "../session/session";
import { PluginsView } from "../plugins/PluginsView";
import { PluginMountHost } from "../plugins/mounts";
import { usePluginRegistry } from "../plugins/registry";
import { PanelDivider } from "../tools/PanelDivider";
import { useKept } from "../kit/keptState";
import { LiveView } from "./LiveView";
import { useStreaming } from "../live/cameras";
import { OfflineAdd } from "./OfflineAdd";
import { FavoritesView } from "./FavoritesView";
import { SessionsView } from "./SessionsView";
import { StartPanel } from "./StartPanel";
import { listedCount, treeOf, type Order, type SectionId } from "./treeModel";
import { WorkspaceTree } from "./WorkspaceTree";
import { UNTITLED } from "./useWindowTitle";
import { VIEW_TITLES, type BuiltinView } from "./views";

/** The views that list the workspace's items: the sections each lists, the orders it offers, its search placeholder and its empty message. */
const LISTINGS: Partial<
  Record<
    BuiltinView,
    { listed: readonly SectionId[]; orders: readonly Order[]; search: string; empty: string }
  >
> = {
  workspace: {
    listed: ["live", "videos", "playlists", "other"],
    orders: ["workspace", "name"],
    search: "Search items",
    empty: "No items",
  },
  offline: {
    listed: ["videos", "playlists"],
    orders: ["workspace", "name", "location"],
    search: "Search files",
    empty: "No videos or playlists",
  },
};

/** The items the Workspace header's Add menu offers once the workspace is non-empty. */
const ADD_ITEMS: readonly CommandId[] = ["add-video", "add-live-stream", "add-playlist"];

/** The views that list the workspace's items. */
export const LISTED_VIEWS = Object.keys(LISTINGS) as BuiltinView[];

/**
 * The sidebar: a title and the view's content; the Live view has its own toolbar and says in the header how many
 * streams run, the Offline view how many videos and playlists it lists. The Workspace view is titled with the workspace's name,
 * `Untitled` without one, and a dot while it has unsaved changes; while it has no items it shows the start panel
 * instead of the list. Its right edge drags: between what the view needs
 * and half the space beside the activity bar, remembered while the window lives, and a drag to nothing hides it.
 */
export function Sidebar({
  view: asked,
  recents = [],
  canAddBookmark = false,
  hideNarrow = false,
  onRun,
  onAddLive,
}: {
  view: SidebarView;
  recents?: readonly RecentWorkspace[];
  /** True when the active playback viewer can record a bookmark at the current frame. */
  canAddBookmark?: boolean;
  /** Hides an empty cold-start Workspace sidebar below `sm` so the main Workspace Hub remains visible. */
  hideNarrow?: boolean;
  onRun: (id: string) => void;
  onAddLive: (seed: AddSeed) => void;
}) {
  // A plugin mount the registry no longer has (its plugin was removed or failed) shows the Plugins view.
  const plugin = usePluginRegistry().sidebar.find(
    (candidate) => typeof asked !== "string" && candidate.fullId === asked.plugin.view,
  );
  const owner = useOwnerSeat();
  const view: BuiltinView =
    typeof asked !== "string" ? "plugins" : asked === "favorites" && !owner ? "workspace" : asked;
  const listing = LISTINGS[view];
  // The width the user dragged to, kept while the sidebar is hidden and shown again.
  const [width, setWidth] = useKept<number | null>("sidebar:width", null);
  const [, setShell] = useView("sidebar");
  const streaming = useStreaming();
  const workspace = useDoc()?.workspace;
  const offline = useMemo(
    () =>
      workspace && view === "offline" && listing
        ? listedCount(treeOf(workspace), listing.listed)
        : 0,
    [workspace, view, listing],
  );
  const marked = useMemo(
    () => (workspace && view === "bookmarks" ? countOf(workspace.bookmarks) : 0),
    [workspace, view],
  );
  const named = view === "workspace" ? workspace : undefined;
  // An empty workspace shows the start panel alone, which scrolls with the recent workspaces; items replace it.
  const starting = view === "workspace" && (workspace?.items.length ?? 0) === 0;
  const rename = useRenameWorkspace();
  const canEdit = useCan("content");
  const allowed = useAllowed();
  const { state: sessionState } = useSession();
  const { participants } = useParticipants();
  const addEntries: MenuEntry[] = ADD_ITEMS.map((id) => ({
    kind: "action",
    id,
    label: command(id).label,
    disabled: !allowed[scopeOf(id)],
  }));
  const headerAction =
    view === "live" && streaming > 0 ? (
      <span className="text-small text-muted">{`${streaming} streaming`}</span>
    ) : view === "sessions" && sessionState !== "none" && participants.length > 0 ? (
      <span className="text-small text-muted">{participants.length}</span>
    ) : offline + marked > 0 ? (
      <span className="text-small text-muted">{offline + marked}</span>
    ) : named ? (
      <span className="flex items-center gap-xs">
        {named.modified && (
          <span
            role="img"
            aria-label="Unsaved changes"
            title="Unsaved changes"
            className="size-m shrink-0 rounded-full bg-accent"
          />
        )}
        {!starting && (
          <MenuButton
            label="Add"
            icon="plus"
            alignEnd
            title="Add to workspace"
            entries={addEntries}
            onSelect={({ id }) => onRun(id)}
          />
        )}
      </span>
    ) : undefined;
  return (
    <aside
      aria-label="Sidebar"
      data-cursor-region="sidebar"
      style={width === null ? undefined : ({ "--sidebar-width": `${width}px` } as CSSProperties)}
      className={`relative flex shrink-0 flex-col max-sm:min-h-0 max-sm:w-full max-sm:flex-1 sm:w-[var(--sidebar-width,var(--spacing-sidebar))] sm:max-w-[calc((100%-var(--spacing-activity))/2)] sm:min-w-sidebar-least sm:border-r sm:border-line ${hideNarrow ? "max-sm:hidden" : ""}`}
    >
      <PanelDivider
        label="Resize sidebar"
        dock="left"
        className="max-sm:hidden"
        onResize={setWidth}
        onClose={() => setShell((shown) => ({ ...shown, open: false }))}
      />
      <ViewPanel
        key={named?.epoch}
        title={named ? (named.name ?? UNTITLED) : (plugin?.title ?? VIEW_TITLES[view])}
        tooltip={named ? (named.file ?? undefined) : undefined}
        edit={
          named && canEdit
            ? { label: "Workspace name", onEdit: rename.edit, onDone: rename.done }
            : undefined
        }
        cursorId="sidebar:title"
        action={headerAction}
      >
        {view === "favorites" ? (
          <FavoritesView />
        ) : plugin ? (
          <PluginMountHost key={plugin.fullId} name={plugin.fullId} render={plugin.render} />
        ) : view === "live" ? (
          <LiveView onAdd={onAddLive} />
        ) : (
          <div
            className={`flex flex-col gap-m p-s ${listing || view === "bookmarks" ? "min-h-0 flex-1" : ""}`}
          >
            {starting && (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <StartPanel recents={recents} onRun={onRun} />
              </div>
            )}
            {listing && !starting && <WorkspaceTree key={view} view={view} {...listing} />}
            {view === "offline" && <OfflineAdd onRun={onRun} />}
            {view === "bookmarks" && (
              <BookmarksView onAdd={canAddBookmark ? () => onRun("add-bookmark") : undefined} />
            )}
            {view === "sessions" && <SessionsView />}
            {view === "plugins" && <PluginsView />}
          </div>
        )}
      </ViewPanel>
    </aside>
  );
}
