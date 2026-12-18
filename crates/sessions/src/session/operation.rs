//! Permission-relevant operations, independent of how a command's arguments are represented.

use super::Scope;
use workspace::Source;

/// What admitting an item reads. The strongest requirement in a batch applies to the whole batch.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ItemInput {
    /// Just the stream recipe.
    Recipe,
    /// The owner's camera scan and its login.
    Scan,
    /// A file on the host.
    HostFile,
}

impl ItemInput {
    pub(super) fn from_source(source: &Source) -> Self {
        match source {
            Source::Video(_) | Source::Playlist(_) => Self::HostFile,
            Source::Live(_) | Source::Unreadable(_) => Self::Recipe,
        }
    }

    fn scope(self) -> Scope {
        match self {
            Self::Recipe => Scope::Content,
            Self::Scan => Scope::Control,
            Self::HostFile => Scope::Host,
        }
    }
}

/// Policy shared by socket admission and the Session's independent check of a prepared command.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Operation {
    /// Stable name for diagnostics; never used to decide authorization.
    pub name: &'static str,
    /// Permission required.
    pub scope: Scope,
}

impl Operation {
    const fn new(name: &'static str, scope: Scope) -> Self {
        Self { name, scope }
    }

    /// Append items in a batch.
    pub fn add_items(inputs: impl Iterator<Item = ItemInput>) -> Self {
        Self::new(
            "addItems",
            inputs.max().unwrap_or(ItemInput::Recipe).scope(),
        )
    }
    /// Append a resolved item.
    pub fn add_resolved(input: ItemInput) -> Self {
        Self::new("addResolved", input.scope())
    }
    /// Edit an item.
    pub fn edit_item(input: ItemInput) -> Self {
        Self::new("editItem", input.scope())
    }
    /// Edit from a staged resolve ticket.
    pub const EDIT_RESOLVED: Self = Self::new("editResolved", Scope::Host);
    /// Open an item's viewer.
    pub const OPEN_VIEWER: Self = Self::new("openViewer", Scope::Content);
    /// Close an item's viewer.
    pub const CLOSE_VIEWER: Self = Self::new("closeViewer", Scope::Content);
    /// Resolve an item already in the workspace.
    pub const RESOLVE: Self = Self::new("resolve", Scope::Content);
    /// Respond to a source change.
    pub const SOURCE_CHANGED: Self = Self::new("sourceChanged", Scope::Content);
    /// Remove an item.
    pub const REMOVE: Self = Self::new("remove", Scope::Content);
    /// Rename an item.
    pub const RENAME_ITEM: Self = Self::new("renameItem", Scope::Content);
    /// Change entry or lane visibility.
    pub const SET_HIDDEN: Self = Self::new("setHidden", Scope::Content);
    /// Change a lane's matching policy.
    pub const SET_LANE_MATCHING: Self = Self::new("setLaneMatching", Scope::Content);
    /// Change a derived lane.
    pub const SET_DERIVED_LANE: Self = Self::new("setDerivedLane", Scope::Host);
    /// Name the workspace.
    pub const RENAME_WORKSPACE: Self = Self::new("renameWorkspace", Scope::Content);
    /// Change a plugin's persisted state.
    pub const SET_VIEW_STATE: Self = Self::new("setViewState", Scope::Host);
    /// Change bookmarks or reviewed marks.
    pub const BOOKMARK: Self = Self::new("bookmark", Scope::Content);
    /// Follow the presenter's view.
    pub const FOLLOW: Self = Self::new("follow", Scope::Follow);
    /// Change a viewer's viewport.
    pub const SET_VIEWPORT: Self = Self::new("setViewport", Scope::View);
    /// Change an overlay's visibility.
    pub const SET_OVERLAY: Self = Self::new("setOverlay", Scope::View);
    /// Control sharing.
    pub const CONTROL: Self = Self::new("control", Scope::Control);
    /// Replace the workspace (new, open, discard or restore).
    pub const fn replace(name: &'static str) -> Self {
        Self::new(name, Scope::Host)
    }
    /// Write the workspace file.
    pub const SAVE: Self = Self::new("workspace.save", Scope::Host);
    /// Dismiss a recovery offer.
    pub const KEEP: Self = Self::new("workspace.keep", Scope::Content);
    /// Write bookmarks to a file.
    pub const EXPORT_BOOKMARKS: Self = Self::new("workspace.exportBookmarks", Scope::Host);
}
