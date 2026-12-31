import { COMMANDS, type CommandId } from "../generated/settings";
import type { CommandInfo, RecentWorkspace } from "../generated/api";
import type { MenuEntry } from "../kit/Menu";
import { RECENT_ID, recentLabel } from "./recents";

/** What the backend knows of a command: its label, default key and whether holding the key repeats it. */
export type Command = (typeof COMMANDS)[number];

/** What a command needs of the seat: `host`, `content`, `view`, or `app` (always allowed). */
export type Scope = Command["scope"];

/** The command with this id. */
export function command(id: CommandId): Command {
  const found = COMMANDS.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`unknown command ${id}`);
  return found;
}

/** The effective key of every command, built-in or a plugin's `<plugin>.<id>`, as the backend reports it. */
export type Shortcuts = Record<string, string | null>;

type Layout =
  | { kind: "separator" }
  | { kind: "action" | "check"; id: CommandId; viewer?: boolean }
  | { kind: "recents" }
  | { kind: "favorites" }
  | { kind: "submenu"; label: string; items: readonly Layout[] };

const SEPARATOR = { kind: "separator" } as const;
const action = (id: CommandId): Layout => ({ kind: "action", id });

const check = (id: CommandId): Layout => ({ kind: "check", id });
/** The viewer commands that switch something, which every menu shows with a tick while it is on. */
export const VIEWER_CHECKS: ReadonlySet<CommandId> = new Set([
  "lane-fullscreen",
  "media-tools",
  "info-overlay",
]);
const submenu = (label: string, items: readonly Layout[]): Layout => ({
  kind: "submenu",
  label,
  items,
});

const viewer = (id: CommandId): Layout => ({
  kind: VIEWER_CHECKS.has(id) ? "check" : "action",
  id,
  viewer: true,
});

/** The menu bar's layout: which commands sit in which menu. Labels, keys and repeat come from the backend. */
export const MENUS: readonly { label: string; items: readonly Layout[] }[] = [
  {
    label: "File",
    items: [
      action("new-workspace"),
      action("open-workspace"),
      { kind: "recents" },
      action("save-workspace"),
      action("save-workspace-as"),
      SEPARATOR,
      action("add-video"),
      action("add-live-stream"),
      action("add-playlist"),
      { kind: "favorites" },
      SEPARATOR,
      action("keyboard-shortcuts"),
      action("settings"),
      action("clear-cache"),
      SEPARATOR,
      action("exit"),
    ],
  },
  {
    label: "View",
    items: [
      check("fullscreen"),
      viewer("lane-fullscreen"),
      viewer("media-tools"),
      check("sidebar"),
      SEPARATOR,
      viewer("zoom-in"),
      viewer("zoom-out"),
      viewer("zoom-reset"),
      SEPARATOR,
      submenu("Playback", [
        viewer("play-pause"),
        SEPARATOR,
        viewer("step-forward"),
        viewer("step-back"),
        viewer("step-forward-10"),
        viewer("step-back-10"),
        viewer("next-difference"),
        viewer("previous-difference"),
        SEPARATOR,
        viewer("speed-up"),
        viewer("speed-down"),
      ]),
      SEPARATOR,
      check("lane-names"),
      check("object-details"),
      viewer("info-overlay"),
      SEPARATOR,
      viewer("add-bookmark"),
      viewer("export-video"),
    ],
  },
  { label: "Help", items: [action("quick-setup"), action("about")] },
];

/** Whether `id` is a plugin's command, `<plugin id>.<command id>`: a built-in's has no dot. */
export const isPluginCommand = (id: string): boolean => id.includes(".");

/** The scope of the command `id`: a plugin's changes the workspace; an unknown built-in is a programming error. */
export function scopeOf(id: string): Scope {
  if (id === "favorites") return "host";
  if (isPluginCommand(id)) return "content";
  return command(id as CommandId).scope;
}

/** Drops a separator that would lead, trail or follow another. */
function tidy(entries: readonly MenuEntry[]): MenuEntry[] {
  const kept: MenuEntry[] = [];
  for (const item of entries) {
    const last = kept.at(-1);
    if (item.kind !== "separator" || (last && last.kind !== "separator")) kept.push(item);
  }
  if (kept.at(-1)?.kind === "separator") kept.pop();
  return kept;
}

/** The entries of the plugin commands that apply `on` an app, item or lane, or to anything when `on` is absent; `enabled` is whether the seat may change the workspace, which they all do. */
export function pluginEntries(
  plugins: readonly CommandInfo[],
  shortcuts: Partial<Shortcuts>,
  enabled: boolean,
  on?: string,
): MenuEntry[] {
  return plugins
    .filter((plugin) => on === undefined || plugin.on === on)
    .map(({ id, title }) => ({
      kind: "action",
      id,
      label: title,
      plugin: id,
      shortcut: shortcuts[id] ?? undefined,
      disabled: !enabled,
    }));
}

/**
 * The menus as this window shows them: wired app commands and implemented viewer commands, each with its label
 * and key. Viewer commands without a target stay visible but disabled, as do commands outside allowed scopes.
 * Open Recent lists `recents` and comes with Open Workspace. The Plugins menu lists every command of `plugins`.
 */
export function menusFor(
  allowed: Record<Scope, boolean>,
  wired: ReadonlySet<string>,
  shortcuts: Shortcuts,
  recents: readonly RecentWorkspace[] = [],
  plugins: readonly CommandInfo[] = [],
  views: readonly MenuEntry[] = [],
): { label: string; entries: MenuEntry[] }[] {
  const build = (items: readonly Layout[]): MenuEntry[] =>
    tidy(
      items.flatMap((item): MenuEntry[] => {
        if (item.kind === "separator") return [item];
        if (item.kind === "submenu") {
          const entries = build(item.items);
          return entries.length > 0 ? [{ kind: "submenu", label: item.label, items: entries }] : [];
        }
        if (item.kind === "favorites") {
          return wired.has("favorites")
            ? [{ kind: "action", id: "favorites", label: "Favorites", disabled: !allowed.host }]
            : [];
        }
        if (item.kind === "recents") {
          if (!wired.has("open-workspace")) return [];
          const entries: MenuEntry[] = recents.map(({ path, name }) => ({
            kind: "action",
            id: `${RECENT_ID}${path}`,
            label: recentLabel(name),
            tip: path,
            disabled: !allowed.host,
          }));
          return [
            {
              kind: "submenu",
              label: "Open Recent",
              items: entries.length
                ? entries
                : [{ kind: "action", id: "recent-none", label: "None", disabled: true }],
            },
          ];
        }
        if (!wired.has(item.id) && !item.viewer) return [];
        return [
          {
            kind: item.kind,
            id: item.id,
            label: command(item.id).label,
            tip: command(item.id).description ?? undefined,
            shortcut: shortcuts[item.id] ?? undefined,
            disabled: !wired.has(item.id) || !allowed[command(item.id).scope],
          },
        ];
      }),
    );
  const menus = MENUS.map((menu) => ({ label: menu.label, entries: build(menu.items) }));
  // Plugins sits before Help, which stays last.
  menus.splice(-1, 0, {
    label: "Plugins",
    entries: tidy([
      ...build([action("plugins")]).map((entry) => ({ ...entry, label: "Manage Plugins" })),
      SEPARATOR,
      ...views,
      SEPARATOR,
      ...pluginEntries(plugins, shortcuts, allowed.content),
    ]),
  });
  return menus.filter((menu) => menu.entries.length > 0);
}
