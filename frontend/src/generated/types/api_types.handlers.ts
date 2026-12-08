// Generated from api_types::handlers by make; do not edit.

import type { ErrorWire } from "./api_types.error";
import type { Field } from "./handler_api.form";
import type { On, Place } from "./handler_api.placement";

/**
 * A menu entry and shortcut a plugin adds.
 */
export type CommandInfo = { 
/**
 * `<plugin id>.<command id>`.
 */
id: string, 
/**
 * What the user reads.
 */
title: string, 
/**
 * What it applies to.
 */
on: On, 
/**
 * The default key, such as `Ctrl+Alt+E`.
 */
key?: string, 
/**
 * The id of the plugin's own decoder, task or view it runs.
 */
runs: string, };

/**
 * One thing a plugin lists: a handler, or one it lists that this build cannot use.
 */
export type ContributionRow = { 
/**
 * The manifest `kind`: `decoder`, `playlist_resolver`, `task`, `view` or `command`; for a skipped row whatever
 * the manifest says.
 */
kind: string, 
/**
 * The handler id; empty for a skipped row that has none.
 */
id: string, 
/**
 * What the user reads.
 */
name: string, 
/**
 * What else tells it apart: a decoder's file extensions, a view's place, a command's target. May be empty.
 */
detail: string, 
/**
 * Why it is not used; absent for a handler that runs.
 */
skipped?: string, };

/**
 * The body of `POST /api/plugins/grants`: binds a user-picked path on the host to an opaque grant for `plugin`.
 */
export type CreateGrantRequest = { 
/**
 * The installed plugin id receiving the grant.
 */
plugin: string, 
/**
 * Absolute path on the backend's machine chosen by the Owner.
 */
path: string, 
/**
 * Whether the path must be a file or a folder.
 */
kind: GrantKind, };

/**
 * An overlay file decoder.
 */
export type DecoderInfo = { 
/**
 * The handler id that selects the decoder.
 */
handler: string, 
/**
 * What the user reads.
 */
display_name: string, 
/**
 * One sentence on what it reads; absent when it has none.
 */
description?: string, 
/**
 * The file name endings it reads: lowercase, with the dot. Empty means any file.
 */
extensions: Array<string>, 
/**
 * The options it takes, in the order they are shown; empty for a decoder without any.
 */
options: Array<Field>, 
/**
 * Whether it can decode a live stream's overlay, not only a file.
 */
live: boolean, };

/**
 * One entry returned by `GET /api/plugins/grants/list`.
 */
export type GrantEntry = { 
/**
 * Relative POSIX (`/`-separated) path from the grant root.
 */
path: string, 
/**
 * Entry file or folder name.
 */
name: string, 
/**
 * Whether this entry is a file or a folder.
 */
kind: GrantKind, 
/**
 * File size in bytes; absent for folders.
 */
size?: number, };

/**
 * The opaque grant returned to the host and plugin view; never carries the full host path.
 */
export type GrantInfo = { 
/**
 * Opaque grant token scoped to the owning plugin.
 */
grant: string, 
/**
 * Whether the grant points to a file or a folder.
 */
kind: GrantKind, 
/**
 * The final path component (display name) of the granted file or folder.
 */
name: string, };

/**
 * Whether a scoped plugin file grant points to a single file or a folder tree.
 */
export type GrantKind = "file" | "folder";

/**
 * The answer to `GET /api/plugins/grants/list`.
 */
export type GrantListing = { 
/**
 * Entries under the listed folder, sorted folders-first then case-insensitively by path.
 */
entries: Array<GrantEntry>, 
/**
 * True when the listing hit the server's entry cap and omitted remaining entries.
 */
truncated: boolean, };

/**
 * The body of `GET /api/handlers`.
 */
export type HandlersInfo = { 
/**
 * The overlay file decoders.
 */
decoders: Array<DecoderInfo>, 
/**
 * The playlist resolvers.
 */
resolvers: Array<ResolverInfo>, };

/**
 * The body of `POST /api/plugins/install`.
 */
export type InstallRequest = { 
/**
 * The absolute path of the plugin's folder, or of its `ax-devil-plugin.json`.
 */
path: string, };

/**
 * A handler that reads lanes, which the user picks and gives options: a derived-lane handler, or a task.
 */
export type LaneReaderInfo = { 
/**
 * The handler id.
 */
id: string, 
/**
 * Which kind of handler it is.
 */
kind: ReaderKind, 
/**
 * What the user reads.
 */
name: string, 
/**
 * `(key, label)` of each lane it reads, in order.
 */
lanes: Array<[string, string]>, 
/**
 * Whether it is also given the video.
 */
video: boolean, 
/**
 * The options it takes, in the order they are shown.
 */
options: Array<Field>, };

/**
 * The query of `GET /api/lanes/scenes`: up to [`MAX_LANE_SAMPLES`] samples of one lane of an entry, from sample
 * number `from`.
 */
export type LaneScenesQuery = { 
/**
 * The item that holds the entry.
 */
item: string, 
/**
 * The entry.
 */
entry: string, 
/**
 * The lane's slot.
 */
slot: string, 
/**
 * The number of the first sample.
 */
from: number, 
/**
 * How many samples; at most [`MAX_LANE_SAMPLES`].
 */
count: number, };

/**
 * The query of `GET /api/plugins/grants/list`.
 */
export type ListGrantRequest = { 
/**
 * The owning plugin id.
 */
plugin: string, 
/**
 * The opaque grant token.
 */
grant: string, 
/**
 * Optional relative path within a folder grant.
 */
path?: string, 
/**
 * Whether to list subdirectories recursively (capped at server limits).
 */
recursive?: boolean, };

/**
 * The query of `GET /api/plugins/grants/recent`.
 */
export type ListGrantsRequest = { 
/**
 * The owning plugin id.
 */
plugin: string, };

/**
 * The answer to `GET /api/plugins/grants/recent`: existing grants owned by a plugin, most recently used first.
 */
export type PluginGrants = { 
/**
 * Opaque grants still present on disk, ordered most-recently-used first.
 */
grants: Array<GrantInfo>, };

/**
 * One plugin.
 */
export type PluginInfo = { 
/**
 * Where it comes from.
 */
source: PluginSource, 
/**
 * Whether it loaded.
 */
status: PluginStatus, };

/**
 * Where a plugin comes from.
 */
export type PluginSource = { "kind": "built_in" } | { "kind": "installed", 
/**
 * The manifest file the registry names.
 */
manifest: string, 
/**
 * The folder the manifest is in.
 */
folder: string, };

/**
 * Whether a plugin can be used.
 */
export type PluginStatus = { "state": "loaded", 
/**
 * The plugin id.
 */
id: string, 
/**
 * What the user reads.
 */
name: string, 
/**
 * Free text from the manifest; the app's version for a built-in.
 */
version: string, 
/**
 * What it provides, in the order it lists them, then what it lists that this build cannot use.
 */
rows: Array<ContributionRow>, 
/**
 * The form of the plugin's own settings; empty when it has none.
 */
settings: Array<Field>, 
/**
 * The settings the plugin runs with: the stored values with the defaults filled in.
 */
values: Record<string, unknown>, 
/**
 * The pages it shows.
 */
views: Array<ViewInfo>, 
/**
 * The menu entries and shortcuts it adds.
 */
commands: Array<CommandInfo>, 
/**
 * The lane decoders and tasks it provides, which read lanes.
 */
readers: Array<LaneReaderInfo>, } | { "state": "failed", 
/**
 * What is wrong, naming the manifest field when there is one.
 */
reason: string, };

/**
 * The body of `GET /api/plugins`: the built-in plugins, then the installed ones, whether or not they loaded.
 */
export type PluginsInfo = { 
/**
 * The built-ins, then one per registry entry in install order.
 */
plugins: Array<PluginInfo>, 
/**
 * Why the registry itself could not be used, in which case no installed plugin loaded.
 */
problem?: string, };

/**
 * What a lane reader is.
 */
export type ReaderKind = "derived_lane" | "task";

/**
 * The body of `POST /api/plugins/remove`.
 */
export type RemoveRequest = { 
/**
 * The id of an installed plugin, or the absolute path of its manifest or folder.
 */
target: string, };

/**
 * The body of `POST /api/resolvers/{id}/resolve`.
 */
export type ResolveRequest = { 
/**
 * The Session of the window that asks; only a seat of that Session can add the resolved item.
 */
session: string, 
/**
 * The settings the resolver's schema declares.
 */
settings: Record<string, unknown>, };

/**
 * The answer to a resolve: the resolved item, held by the backend until a `DocCommand::AddResolved` adds it.
 */
export type ResolvedInfo = { 
/**
 * The item's id.
 */
item: string, };

/**
 * A playlist resolver and the form its settings take.
 */
export type ResolverInfo = { 
/**
 * The id the resolver is named by.
 */
id: string, 
/**
 * What the user reads.
 */
display_name: string, 
/**
 * One sentence on what the resolver does.
 */
description: string, 
/**
 * The name of the installed plugin that provides it; absent for a built-in.
 */
plugin?: string, 
/**
 * The settings, in the order they are shown.
 */
fields: Array<Field>, };

/**
 * The body of `POST /api/resolvers/{id}/scan`.
 */
export type ScanRequest = { 
/**
 * The `Scan` field to find values for.
 */
field: string, 
/**
 * The settings entered so far.
 */
settings: Record<string, unknown>, };

/**
 * The body of `POST /api/plugins/settings`.
 */
export type SettingsRequest = { 
/**
 * The id of an installed plugin, or the absolute path of its manifest or folder.
 */
plugin: string, 
/**
 * The plugin's settings, checked against its form; replaces the stored ones unless `merge` is true.
 */
values: Record<string, unknown>, 
/**
 * When true, merges `values` into the currently stored settings (`null` removes a key) under the server lock.
 */
merge?: boolean, };

/**
 * One line of the answer to a task run, a stream of JSON lines: any number of `progress`, then one `done` or
 * `error`.
 */
export type TaskLine = { "progress": TaskProgressInfo } | { "done": { 
/**
 * Optional JSON value returned by the task.
 */
result?: unknown, } } | { "error": ErrorWire };

/**
 * How far a task is, as it last said.
 */
export type TaskProgressInfo = { 
/**
 * Units finished.
 */
done?: number, 
/**
 * Units in all, when the task knows.
 */
total?: number, 
/**
 * What it is doing now.
 */
text?: string, };

/**
 * The body of `POST /api/tasks/{id}/run`: the lanes of one entry (when the task reads lanes or video), by the key
 * the task reads them under, plus options and optional plugin-owned file/folder grants for path options.
 */
export type TaskRunRequest = { 
/**
 * The item that holds the entry; omitted when the task reads neither lanes nor video.
 */
item?: string, 
/**
 * The entry whose lanes the task reads; omitted when the task reads neither lanes nor video.
 */
entry?: string, 
/**
 * The slot of the lane given to each input key the task declares.
 */
lanes: { [key in string]?: string }, 
/**
 * The options the task declares.
 */
options: Record<string, unknown>, 
/**
 * File/folder option keys resolved from capability grants owned by the task's plugin.
 */
grants?: { [key in string]?: string }, };

/**
 * The body of `POST /api/plugins/update`.
 */
export type UpdateRequest = { 
/**
 * The id of an installed plugin, or the absolute path of its manifest or folder.
 */
target: string, };

/**
 * A page a plugin shows.
 */
export type ViewInfo = { 
/**
 * The view id, unique within its plugin.
 */
id: string, 
/**
 * What the user reads.
 */
title: string, 
/**
 * The name of an icon.
 */
icon?: string, 
/**
 * Where it is shown.
 */
place: Place, 
/**
 * Where the page is served, `/views/<token>/<document>`. The token lasts until the plugins reload.
 */
url: string, };
