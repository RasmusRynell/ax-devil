//! Types the backend sends to the frontend, exported to TypeScript by `export-types`.

pub mod bookmarks;
pub mod catalogs;
pub mod content;
pub mod endpoints;
mod error;
pub mod handlers;
pub mod inspect;
pub mod live;
pub mod playback;
pub mod render;
pub mod report;
mod session;
pub mod workspace;

pub use error::{Audience, ErrorParams, ErrorWire, project};
pub use session::*;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

/// The version of the generated contract: a hash of every TypeScript file `export-types` writes for the frontend (the
/// types, the constants, the settings tables and the JSON route table, with their doc comments, so a comment-only edit changes it), computed
/// when this crate is built (`contract_version.rs`) and written for the desktop shell to the untracked `desktop/generated/api-version.json`.
/// The sockets, the images, `/api/network` and `/api/launch` are mounted only in the root crate, so changing them does not change it.
/// A client that expects another version refuses the backend.
pub fn api_version() -> &'static str {
    env!("AX_DEVIL_API_VERSION")
}

/// Raised when the desktop shell's own interface (the preload bridge and its IPC) changes in a way a frontend served
/// by a remote backend cannot use. The shell loads a remote backend only when its [`AppInfo::shell`] matches.
// Device persistence uses one fallible batch setter instead of the upstream single-key setter.
// CSV save suggestions may include the workspace folder.
pub const SHELL_API: u32 = 11;

/// Identifies a running backend, so the desktop shell and the development supervisor reuse only a compatible one.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    /// Always `"ax-devil"`.
    pub app: String,
    /// The backend API version, see [`api_version`]; a client that expects another one refuses this backend.
    pub api: String,
    /// The package version.
    pub version: String,
    /// Whether this is a development build that serves no frontend.
    pub development: bool,
    /// The backend process id.
    pub pid: u32,
    /// The desktop shell interface this backend's frontend needs; compare with the shell's own version.
    pub shell: u32,
    /// Whether the caller of this request is the Owner.
    pub owner: bool,
    /// Opaque SHA-256 identity of the settings file saves replace (nearest existing ancestor canonicalized, remaining names unchanged); only an Owner receives it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub config_identity: Option<String>,
}

/// Whether other machines on the network can open this backend with full Owner access.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessState {
    /// Whether Owner remote access is currently enabled.
    pub enabled: bool,
    /// Whether this backend can toggle remote access (true in the desktop app, false for `ax-devil serve`).
    pub controllable: bool,
    /// Whether the active Owner password comes from Settings (hidden from `link` and not regenerated here).
    #[serde(default)]
    pub configured: bool,
    /// The Owner link (`http://<host>:<port>/#password=<secret>`) for an ad-hoc password, or the server address
    /// (`http://<host>:<port>`) when using a password configured in Settings.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub link: Option<String>,
    /// Why no link can be handed out when enabled (for example, the network listener could not bind).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub problem: Option<String>,
}

/// Change requested on `POST /api/remote-access`.
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessRequest {
    /// What to do with Owner remote access.
    pub action: RemoteAccessAction,
}

/// Action on Owner remote access.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum RemoteAccessAction {
    /// Open the network listener and generate an Owner link.
    Enable,
    /// Clear the Owner password and close the network listener if no session is shared.
    Disable,
    /// Replace the Owner password with a fresh one, invalidating the previous link.
    Regenerate,
}

/// What Clear Cache removed, as the sentence to show and the files it could not remove.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CacheCleared {
    /// How much was removed, such as `Removed 3 files (1.2 MiB).`.
    pub summary: String,
    /// One line for each file or folder that could not be cleared: its path and the reason.
    pub failures: Vec<String>,
}

/// What a client learns of a secret: whether it is set and, for a `$NAME` reference, its name. Never the literal, its
/// length or a mask. A client changes a secret by naming it in a [`SettingsPatch`].
#[derive(Serialize, TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SecretState {
    /// Nothing is set.
    Unset,
    /// A literal is set.
    Literal,
    /// The secret is read from the environment variable `name`.
    Reference {
        /// The variable's name, without the `$`.
        name: String,
    },
}

/// A login of the `scan.logins` setting as a client reads it.
#[derive(Serialize, TS)]
pub struct LoginView {
    /// Names the login for as long as it is saved; a save refers to it by this.
    pub id: String,
    /// The user name, as written.
    pub user: String,
    /// The password.
    pub password: SecretState,
}

/// A login of the `scan.logins` setting as a client sends it, in the list that is saved whole and in order. With an
/// `id` it is that saved login, and a missing `password` keeps its saved one; without an `id` it is a new login, which
/// has a `password`. An unknown `id` is refused, and a saved login left out is removed.
#[derive(Deserialize, TS)]
pub struct LoginEdit {
    /// The saved login this is.
    #[ts(optional)]
    pub id: Option<String>,
    /// The user name, as written.
    pub user: String,
    /// The new password, as written.
    #[ts(optional)]
    pub password: Option<String>,
}

/// Every setting and shortcut as the app uses them: the body of `GET /api/settings` and the reply to a save. The keys
/// and command ids are declared once, in the settings crate, and exported to `generated/settings.ts`.
#[derive(Serialize, TS)]
pub struct SettingsState {
    /// Rises with every write to the settings; a state with a lower one is older. The `Changed` notice of the
    /// settings topic on the Session socket carries the same number.
    #[ts(type = "number")]
    pub revision: u64,
    /// Every setting by dotted key, such as `"camera.host"`, with the default when unset and a `$NAME` reference as
    /// written. A secret, and the `password` of a login, is a [`SecretState`]: never the literal.
    #[ts(
        type = "Record<SettingKey, string | boolean | number | SecretState | Array<LoginView> | { enabled: boolean; timeout_ms: number | null; opacity: number } | { tolerance_ms: number | null } | { filter: Record<string, boolean>; ranges: Record<\"score\" | \"confidence\", { min: number | null; max: number | null }>; expression: string }>"
    )]
    pub values: BTreeMap<String, serde_json::Value>,
    /// Keys with a preserved raw value different from the displayed fallback; only explicit edits repair them.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Array<SettingKey>")]
    pub recovered: Option<Vec<String>>,
    /// Commands with a preserved raw override different from the displayed binding.
    #[serde(rename = "recoveredShortcuts", skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Array<string>")]
    pub recovered_shortcuts: Option<Vec<String>>,
    /// What each non-secret setting among `values` that holds a `$NAME` reference gives as it is used (a number for a
    /// whole-number setting), for a form that starts from the value. Only with Full access, since it is the server's
    /// environment; absent for a setting without a reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "Partial<Record<SettingKey, string | number>>")]
    pub resolved: Option<BTreeMap<String, serde_json::Value>>,
    /// The config file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file: Option<SettingsFile>,
    /// The key of every command once the user's changes apply; `null` when unbound.
    #[ts(type = "Record<string, string | null>")]
    pub shortcuts: BTreeMap<String, Option<String>>,
}

/// Where the settings are kept: the file's path on the backend's machine and its format version.
#[derive(Serialize, TS)]
pub struct SettingsFile {
    /// The config file's path.
    pub path: String,
    /// The file format version.
    #[ts(type = "number")]
    pub version: u64,
    /// The log file's path, when this backend writes one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub log: Option<String>,
}

/// The body of `PATCH /api/settings`: the keys to set and to reset. A key that is not named is not touched, so the
/// last write to a key wins. A secret is changed only by naming it; the logins are one list of [`LoginEdit`].
#[derive(Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    /// The freshly compiled revision when changing the default catalog.
    #[serde(default)]
    #[ts(optional)]
    pub catalog_revision: Option<u32>,
    /// The settings to set by dotted key.
    #[serde(default)]
    #[ts(
        optional,
        type = "Partial<Record<SettingKey, string | boolean | number | Array<LoginEdit> | { enabled: boolean; timeout_ms: number | null; opacity: number } | { tolerance_ms: number | null } | { filter: Record<string, boolean>; ranges: Record<\"score\" | \"confidence\", { min: number | null; max: number | null }>; expression: string }>>"
    )]
    pub set: Option<BTreeMap<String, serde_json::Value>>,
    /// The settings to put back to their default.
    #[serde(default)]
    #[ts(optional, type = "Array<SettingKey>")]
    pub reset: Option<Vec<String>>,
    /// The commands to bind: a key, or `null` to unbind.
    #[serde(default)]
    #[ts(optional, type = "Partial<Record<string, string | null>>")]
    pub shortcuts_set: Option<BTreeMap<String, Option<String>>>,
    /// The commands to put back to their own key.
    #[serde(default)]
    #[ts(optional, type = "Array<string>")]
    pub shortcuts_reset: Option<Vec<String>>,
}
