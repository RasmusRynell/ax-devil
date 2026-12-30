//! Wire types for the decoders and playlist resolvers the app knows.

use crate::ErrorWire;
use handler_api::{Field, On};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

/// The body of `GET /api/handlers`.
#[derive(Serialize, TS)]
pub struct HandlersInfo {
    /// The overlay file decoders.
    pub decoders: Vec<DecoderInfo>,
    /// The playlist resolvers.
    pub resolvers: Vec<ResolverInfo>,
}

/// An overlay file decoder.
#[derive(Serialize, TS)]
pub struct DecoderInfo {
    /// The handler id that selects the decoder.
    pub handler: String,
    /// What the user reads.
    pub display_name: String,
    /// One sentence on what it reads; absent when it has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    /// The file name endings it reads: lowercase, with the dot. Empty means any file.
    pub extensions: Vec<String>,
    /// Live topics or data source keys it guarantees it can decode, in preference order (most preferred first).
    pub topics: Vec<String>,
    /// The options it takes, in the order they are shown; empty for a decoder without any.
    pub options: Vec<Field>,
    /// Whether it can decode a live stream's overlay, not only a file.
    pub live: bool,
}

/// The body of `GET /api/plugins`: the built-in plugins, then the installed ones, whether or not they loaded.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize, TS)]
pub struct PluginsInfo {
    /// The built-ins, then one per registry entry in install order.
    pub plugins: Vec<PluginInfo>,
    /// Why the registry itself could not be used, in which case no installed plugin loaded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub problem: Option<String>,
}

/// The body of `POST /api/plugins/install`.
#[derive(Serialize, Deserialize, TS)]
pub struct InstallRequest {
    /// The absolute path of the plugin's folder, or of its `ax-devil-plugin.json`.
    pub path: String,
}

/// The body of `POST /api/plugins/remove`.
#[derive(Serialize, Deserialize, TS)]
pub struct RemoveRequest {
    /// The id of an installed plugin, or the absolute path of its manifest or folder.
    pub target: String,
}

/// The body of `POST /api/plugins/settings`.
#[derive(Serialize, Deserialize, TS)]
pub struct SettingsRequest {
    /// The id of an installed plugin, or the absolute path of its manifest or folder.
    pub plugin: String,
    /// The plugin's settings, checked against its form; replaces the stored ones unless `merge` is true.
    #[ts(type = "Record<string, unknown>")]
    pub values: serde_json::Map<String, serde_json::Value>,
    /// When true, merges `values` into the currently stored settings (`null` removes a key) under the server lock.
    #[serde(default)]
    #[ts(optional)]
    pub merge: Option<bool>,
}

/// The body of `POST /api/plugins/update`.
#[derive(Serialize, Deserialize, TS)]
pub struct UpdateRequest {
    /// The id of an installed plugin, or the absolute path of its manifest or folder.
    pub target: String,
}

/// One plugin.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PluginInfo {
    /// Where it comes from.
    pub source: PluginSource,
    /// Whether it loaded.
    pub status: PluginStatus,
}

/// Where a plugin comes from.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PluginSource {
    /// It ships with the app.
    BuiltIn,
    /// The user installed it.
    Installed {
        /// The manifest file the registry names.
        manifest: String,
        /// The folder the manifest is in.
        folder: String,
    },
}

/// Whether a plugin can be used.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum PluginStatus {
    /// It provides handlers.
    Loaded {
        /// The plugin id.
        id: String,
        /// What the user reads.
        name: String,
        /// Free text from the manifest; the app's version for a built-in.
        version: String,
        /// What it provides, in the order it lists them, then what it lists that this build cannot use.
        rows: Vec<ContributionRow>,
        /// The form of the plugin's own settings; empty when it has none.
        settings: Vec<Field>,
        /// The settings the plugin runs with: the stored values with the defaults filled in.
        #[ts(type = "Record<string, unknown>")]
        values: serde_json::Map<String, serde_json::Value>,
        /// Entry ES module URL (`/plugins/<token>/<entry>`) when the plugin provides a frontend extension.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        frontend: Option<String>,
        /// The menu entries and shortcuts it adds.
        commands: Vec<CommandInfo>,
        /// The lane decoders and tasks it provides, which read lanes.
        readers: Vec<LaneReaderInfo>,
    },
    /// It provides none.
    Failed {
        /// What is wrong, naming the manifest field when there is one.
        reason: String,
    },
}

/// One thing a plugin lists: a handler, or one it lists that this build cannot use.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ContributionRow {
    /// The manifest `kind`: `decoder`, `playlist_resolver`, `task`, `frontend` or `command`; for a skipped row whatever
    /// the manifest says.
    pub kind: String,
    /// The handler id; empty for a skipped row that has none.
    pub id: String,
    /// What the user reads.
    pub name: String,
    /// What else tells it apart: a decoder's file extensions, a command's target, or a frontend entry path. May be empty.
    pub detail: String,
    /// Why it is not used; absent for a handler that runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub skipped: Option<String>,
}

/// A menu entry and shortcut a plugin adds.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct CommandInfo {
    /// `<plugin id>.<command id>`.
    pub id: String,
    /// What the user reads.
    pub title: String,
    /// What it applies to.
    pub on: On,
    /// The default key, such as `Ctrl+Alt+E`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub key: Option<String>,
    /// The id of the plugin's own decoder or task it runs.
    pub runs: String,
}

/// What a lane reader is.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReaderKind {
    /// A derived-lane handler: reads lanes and derives a new lane.
    DerivedLane,
    /// A task: reads lanes and writes whatever it likes elsewhere.
    Task,
}

/// A handler that reads lanes, which the user picks and gives options: a derived-lane handler, or a task.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LaneReaderInfo {
    /// The handler id.
    pub id: String,
    /// Which kind of handler it is.
    pub kind: ReaderKind,
    /// What the user reads.
    pub name: String,
    /// `(key, label)` of each lane it reads, in order.
    pub lanes: Vec<(String, String)>,
    /// Whether it is also given the video.
    pub video: bool,
    /// The options it takes, in the order they are shown.
    pub options: Vec<Field>,
}

/// A playlist resolver and the form its settings take.
#[derive(Serialize, TS)]
pub struct ResolverInfo {
    /// The id the resolver is named by.
    pub id: String,
    /// What the user reads.
    pub display_name: String,
    /// One sentence on what the resolver does.
    pub description: String,
    /// The name of the installed plugin that provides it; absent for a built-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plugin: Option<String>,
    /// The settings, in the order they are shown.
    pub fields: Vec<Field>,
}

/// The body of `POST /api/resolvers/{id}/scan`.
#[derive(Serialize, Deserialize, TS)]
pub struct ScanRequest {
    /// The `Scan` field to find values for.
    pub field: String,
    /// The settings entered so far.
    #[ts(type = "Record<string, unknown>")]
    pub settings: serde_json::Map<String, serde_json::Value>,
}

/// The body of `POST /api/resolvers/{id}/resolve`.
#[derive(Serialize, Deserialize, TS)]
pub struct ResolveRequest {
    /// The Session of the window that asks; only a seat of that Session can add the resolved item.
    pub session: String,
    /// The settings the resolver's schema declares.
    #[ts(type = "Record<string, unknown>")]
    pub settings: serde_json::Map<String, serde_json::Value>,
}

/// The answer to a resolve: the resolved item, held by the backend until a `DocCommand::AddResolved` adds it.
#[derive(Serialize, Deserialize, TS)]
pub struct ResolvedInfo {
    /// The item's id.
    #[ts(type = "string")]
    pub item: foundation::ItemId,
}

/// The body of `POST /api/tasks/{id}/run`: the lanes of one entry (when the task reads lanes or video), by the key
/// the task reads them under, plus options and optional plugin-owned file/folder grants for path options.
#[derive(Serialize, Deserialize, TS)]
pub struct TaskRunRequest {
    /// The session holding the item, required when the task reads lanes or video.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session: Option<String>,
    /// The item that holds the entry; omitted when the task reads neither lanes nor video.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub item: Option<String>,
    /// The entry whose lanes the task reads; omitted when the task reads neither lanes nor video.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub entry: Option<String>,
    /// The slot of the lane given to each input key the task declares.
    #[serde(default)]
    pub lanes: BTreeMap<String, String>,
    /// The options the task declares.
    #[serde(default)]
    #[ts(type = "Record<string, unknown>")]
    pub options: serde_json::Map<String, serde_json::Value>,
    /// File/folder option keys resolved from capability grants owned by the task's plugin.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub grants: BTreeMap<String, String>,
}

/// How far a task is, as it last said.
#[derive(Serialize, Deserialize, TS)]
pub struct TaskProgressInfo {
    /// Units finished.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub done: Option<u64>,
    /// Units in all, when the task knows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub total: Option<u64>,
    /// What it is doing now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
}

/// One line of the answer to a task run, a stream of JSON lines: any number of `progress`, then one `done` or
/// `error`.
#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum TaskLine {
    /// The task reported how far it is.
    Progress(TaskProgressInfo),
    /// The task finished, optionally carrying a structured JSON result.
    Done {
        /// Optional JSON value returned by the task.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "unknown")]
        result: Option<serde_json::Value>,
    },
    /// The task did not finish.
    Error(ErrorWire),
}

/// The query of `GET /api/lanes/scenes`: up to [`MAX_LANE_SAMPLES`] samples of one lane of an entry, from sample
/// number `from`.
#[derive(Serialize, Deserialize, TS)]
pub struct LaneScenesQuery {
    /// The session holding the item.
    pub session: String,
    /// The item that holds the entry.
    pub item: String,
    /// The entry.
    pub entry: String,
    /// The lane's slot.
    pub slot: String,
    /// The number of the first sample.
    pub from: u32,
    /// How many samples; at most [`MAX_LANE_SAMPLES`].
    pub count: u32,
}

/// The most samples one `GET /api/lanes/scenes` answers.
pub const MAX_LANE_SAMPLES: u32 = 2_000;

/// Whether a scoped plugin file grant points to a single file or a folder tree.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum GrantKind {
    /// One regular file.
    File,
    /// A folder whose subtree may be listed and read.
    Folder,
}

/// The body of `POST /api/plugins/grants`: binds a user-picked path on the host to an opaque grant for `plugin`.
#[derive(Serialize, Deserialize, TS)]
pub struct CreateGrantRequest {
    /// The installed plugin id receiving the grant.
    pub plugin: String,
    /// Absolute path on the backend's machine chosen by the Owner.
    pub path: String,
    /// Whether the path must be a file or a folder.
    pub kind: GrantKind,
}

/// The opaque grant returned to the host and plugin view; never carries the full host path.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GrantInfo {
    /// Opaque grant token scoped to the owning plugin.
    pub grant: String,
    /// Whether the grant points to a file or a folder.
    pub kind: GrantKind,
    /// The final path component (display name) of the granted file or folder.
    pub name: String,
}

/// The query of `GET /api/plugins/grants/recent`.
#[derive(Serialize, Deserialize, TS)]
pub struct ListGrantsRequest {
    /// The owning plugin id.
    pub plugin: String,
}

/// The answer to `GET /api/plugins/grants/recent`: existing grants owned by a plugin, most recently used first.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PluginGrants {
    /// Opaque grants still present on disk, ordered most-recently-used first.
    pub grants: Vec<GrantInfo>,
}

/// The query of `GET /api/plugins/grants/list`.
#[derive(Serialize, Deserialize, TS)]
pub struct ListGrantRequest {
    /// The owning plugin id.
    pub plugin: String,
    /// The opaque grant token.
    pub grant: String,
    /// Optional relative path within a folder grant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
    /// Whether to list subdirectories recursively (capped at server limits).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub recursive: Option<bool>,
}

/// One entry returned by `GET /api/plugins/grants/list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GrantEntry {
    /// Relative POSIX (`/`-separated) path from the grant root.
    pub path: String,
    /// Entry file or folder name.
    pub name: String,
    /// Whether this entry is a file or a folder.
    pub kind: GrantKind,
    /// File size in bytes; absent for folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub size: Option<u64>,
}

/// The answer to `GET /api/plugins/grants/list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GrantListing {
    /// Entries under the listed folder, sorted folders-first then case-insensitively by path.
    pub entries: Vec<GrantEntry>,
    /// True when the listing hit the server's entry cap and omitted remaining entries.
    pub truncated: bool,
}
