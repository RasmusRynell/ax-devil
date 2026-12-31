import {
  command,
  pluginEntries,
  scopeOf,
  VIEWER_CHECKS,
  type Scope,
  type Shortcuts,
} from "../client/commands";
import type { CommandInfo } from "../generated/api";
import type { CommandId } from "../generated/settings";
import type { MenuEntry } from "../kit/Menu";

/**
 * What a right click on a lane offers, in order, of the commands its viewer handles; each is a command, so labels and
 * keys match the menus. A live stream handles neither Export Video nor Add Bookmark.
 */
export const LANE_COMMANDS: readonly CommandId[] = [
  "export-video",
  "media-tools",
  "lane-fullscreen",
  "add-bookmark",
  "zoom-reset",
];

/** What Hide tells in its tooltip, wherever it is offered. */
export const HIDE_LANE_TIP =
  "Skip this lane in playback. Bring it back with Unhide in the sidebar.";

/** The entry that hides the clicked lane; it is no command, so it has no key. */
export const HIDE_LANE = "hide-lane";

/** Recording lane actions shared by the sidebar and the picture's context menu. */
export function comparisonEntries(several: boolean, restore: boolean): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (several) entries.push({ kind: "action", id: "showOnlyLane", label: "Show Only This Lane" });
  if (restore)
    entries.push({ kind: "action", id: "restoreLanes", label: "Restore Previous Lanes" });
  return entries;
}

/** The workspace change requested by a comparison menu item. */
export function comparisonCommand(id: string, entry: string, lane: string) {
  if (id === "showOnlyLane") return { type: id, entry, lane } as const;
  if (id === "restoreLanes") return { type: id, entry } as const;
  return null;
}

/** What Export Video tells in its tooltip once the clicked lane can be drawn. */
export const EXPORT_TIP = "Export video with overlays";

/** Why Export Video is disabled while the clicked lane's render catalog has not loaded. */
export const EXPORT_WAITS = "Export is available once the render catalog has loaded";

/**
 * The lane menu's entries for the `commands` the viewer handles, disabled outside the `allowed` scopes; Hide only when the seat may hide lanes. Export
 * video also waits while the clicked lane is `cold`. The `plugins` commands that apply to a lane follow, before Hide.
 */
export function laneContextEntries(
  commands: readonly CommandId[],
  allowed: Record<Scope, boolean>,
  shortcuts: Partial<Shortcuts>,
  canHide: boolean,
  cold: boolean,
  plugins: readonly CommandInfo[] = [],
  comparison: readonly MenuEntry[] = [],
): MenuEntry[] {
  const entries: MenuEntry[] = commands.map((id) => {
    const waits = id === "export-video" && cold;
    return {
      kind: VIEWER_CHECKS.has(id) ? "check" : "action",
      id,
      label: id === "export-video" ? "Export Video" : command(id).label,
      shortcut: shortcuts[id] ?? undefined,
      disabled: waits || !allowed[scopeOf(id)],
      reason: waits ? EXPORT_WAITS : undefined,
      tip: id === "export-video" ? EXPORT_TIP : undefined,
    };
  });
  const own = pluginEntries(plugins, shortcuts, allowed.content, "lane");
  return [
    ...entries,
    ...(own.length > 0 ? [{ kind: "separator" } as const, ...own] : []),
    ...(canHide
      ? [
          { kind: "separator" } as const,
          ...comparison,
          { kind: "action", id: HIDE_LANE, label: "Hide", tip: HIDE_LANE_TIP } as const,
        ]
      : []),
  ];
}
