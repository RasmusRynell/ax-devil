import { useEffect, useState, type CSSProperties } from "react";
import { BookmarksView } from "../bookmarks/BookmarksView";
import type { SidebarView } from "../generated/api";
import { SegmentedControl } from "../kit/Chips";
import { IconButton } from "../kit/IconButton";
import { useKept } from "../kit/keptState";
import { ViewPanel } from "../kit/ViewPanel";
import type { AddSeed } from "../live/cameras";
import { PluginMountHost } from "../plugins/mounts";
import { usePluginRegistry } from "../plugins/registry";
import { useCan, useView } from "../session/session";
import { PanelDivider } from "../tools/PanelDivider";
import { LiveView } from "./LiveView";
import { SessionsView } from "./SessionsView";
import { WorkspaceTree } from "./WorkspaceTree";

const MODES = [
  ["offline", "Offline"],
  ["live", "Live"],
] as const;
type Mode = (typeof MODES)[number][0];
const TABS = [
  ["sources", "Sources", "list-video"],
  ["bookmarks", "Bookmarks", "bookmark"],
  ["sessions", "Sessions", "users"],
] as const;
const OFFLINE = {
  listed: ["videos", "playlists", "other"],
  orders: ["workspace", "name", "location"],
  search: "Search files",
  empty: "No videos or playlists",
} as const;

/** All destinations occupy the same resizable panel. Sources returns to the last mode shown in this window. */
export function Sidebar({
  view,
  canAddBookmark = false,
  onRun,
  onAddLive,
}: {
  view: SidebarView;
  canAddBookmark?: boolean;
  onRun: (id: string) => void;
  onAddLive: (seed: AddSeed) => void;
}) {
  // A drag through the minimum to close the panel never commits that intermediate width.
  const [savedWidth, saveWidth] = useKept<number | null>("sidebar:width", null);
  const [width, setWidth] = useState(savedWidth);
  const [last, setLast] = useKept<Mode>("sources:mode", "offline");
  const [, setSidebar] = useView("sidebar");
  const canView = useCan("view");
  const mount = usePluginRegistry().sidebar.find(
    (entry) => typeof view !== "string" && entry.fullId === view.plugin.view,
  );
  const current = typeof view === "string" ? view : mount ? null : last;
  const mode = current === "live" || current === "offline" ? current : null;
  useEffect(() => {
    if (mode) setLast(mode);
  }, [mode, setLast]);
  const show = (next: SidebarView) => setSidebar({ view: next, open: true });

  return (
    <aside
      aria-label="Sidebar"
      data-cursor-region="sidebar"
      style={width === null ? undefined : ({ "--sidebar-width": `${width}px` } as CSSProperties)}
      className="relative flex min-h-0 shrink-0 flex-col bg-panel max-sm:w-full max-sm:flex-1 sm:w-[var(--sidebar-width,var(--spacing-sidebar))] sm:max-w-1/2 sm:min-w-sidebar-least sm:border-r sm:border-line"
    >
      <PanelDivider
        label="Resize sidebar"
        dock="left"
        className="max-sm:hidden"
        onResize={(next, final) => {
          setWidth(next);
          if (final) saveWidth(next);
        }}
        onClose={() => setSidebar((shown) => ({ ...shown, open: false }))}
      />
      <nav
        aria-label="Sidebar views"
        className="flex h-bar shrink-0 items-center justify-between gap-xs border-b border-line px-s"
      >
        {TABS.map(([id, label, icon]) => (
          <IconButton
            key={id}
            data-cursor-id={`tab:${id}`}
            icon={icon}
            label={label}
            caption={id === "sources" && <span className="text-aside font-medium">{label}</span>}
            className={`rounded-control text-muted aria-pressed:bg-accent/10 aria-pressed:text-accent ${id === "sources" ? "w-auto! gap-s px-m!" : "w-header!"}`}
            aria-pressed={id === "sources" ? Boolean(mode) : current === id}
            disabled={!canView}
            onClick={() => show(id === "sources" ? (mode ?? last) : id)}
          />
        ))}
      </nav>
      {mount && (
        <ViewPanel title={mount.title}>
          <PluginMountHost key={mount.fullId} name={mount.fullId} render={mount.render} />
        </ViewPanel>
      )}
      {mode && (
        <section aria-label="Sources" className="flex min-h-0 flex-1 flex-col gap-s p-s">
          <fieldset disabled={!canView} data-cursor-id="sources:mode" className="min-w-0 shrink-0">
            <SegmentedControl<Mode>
              label="Source type"
              wide
              options={MODES}
              value={mode}
              onChange={show}
            />
          </fieldset>
          {mode === "live" ? (
            <LiveView onAdd={onAddLive} />
          ) : (
            <WorkspaceTree view="offline" {...OFFLINE} />
          )}
        </section>
      )}
      {current === "bookmarks" && (
        <div className="flex min-h-0 flex-1 flex-col p-s">
          <BookmarksView onAdd={canAddBookmark ? () => onRun("add-bookmark") : undefined} />
        </div>
      )}
      {current === "sessions" && (
        <section
          aria-label="Sessions"
          className="flex min-h-0 flex-1 flex-col gap-m overflow-y-auto p-m"
        >
          <SessionsView />
        </section>
      )}
    </aside>
  );
}
