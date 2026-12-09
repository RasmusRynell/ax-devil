use crate::{
    bookmark::{Bookmark, BookmarkTarget},
    item::WorkspaceItem,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// The most bytes one plugin's persisted view state may occupy in a workspace.
pub const MOST_VIEW_STATE_BYTES: usize = 64 << 10;

/// The most distinct plugins that may hold view state in one workspace.
pub const MOST_VIEW_STATE_PLUGINS: usize = 64;

/// Whether `key` is a valid key inside a plugin's view state map: 1..=64 ASCII alphanumerics, `_`, `.`, or `-`.
pub fn valid_state_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Whether `id` is a valid plugin id: `[a-z0-9][a-z0-9_-]*`, at most 64 bytes.
pub fn valid_plugin_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

/// The items a user works with, in order, the name they gave the workspace, their bookmarks and reviewed marks, and
/// per-plugin view state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Workspace {
    /// The user's name for the workspace; `None` is Untitled.
    pub name: Option<String>,
    /// Every item, resolved or not, in the order they were added.
    pub items: Vec<WorkspaceItem>,
    /// Every bookmark, in the order made.
    pub bookmarks: Vec<Bookmark>,
    /// The videos and playlist entries marked reviewed.
    pub reviewed: BTreeSet<BookmarkTarget>,
    /// Persisted view state per plugin id, shared across Owner seats and saved with the workspace.
    pub view_state: BTreeMap<String, BTreeMap<String, Value>>,
}
