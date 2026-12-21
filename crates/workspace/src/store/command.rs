use super::{BookmarkCommand, HiddenRef, Saved};
use crate::{Content, ContentId, DerivedLane, ItemId, Workspace, WorkspaceItem};
use foundation::HostPath;
use scene::matching::MatchPolicy;
use std::collections::BTreeMap;

/// A change the workspace accepts.
#[derive(Clone, Debug)]
pub enum DocCommand {
    /// Appends the items, all pending. An item whose id is already in the workspace is replaced in place and
    /// resolves again. With `open`, the results are held until every item has one (or stopped waiting for it), then
    /// committed in the order added, and a viewer should open for the first item that resolved.
    AddItems {
        /// The items to add.
        items: Vec<WorkspaceItem>,
        /// Whether a viewer should open for each.
        open: bool,
    },
    /// Appends an item whose Content is already resolved, and starts no job: the caller resolved it before the item
    /// existed. An item whose id is already in the workspace is replaced in place. With `open`, a viewer should open
    /// for it.
    AddResolved {
        /// The item to add (boxed: a live recipe makes an item much larger than the rest of the enum).
        item: Box<WorkspaceItem>,
        /// What it resolved to.
        content: Box<Content>,
        /// Whether a viewer should open for it.
        open: bool,
    },
    /// Requests a viewer for an item. An item whose viewer was not requested resolves again, so the viewer gets
    /// fresh Content. Does nothing for an unknown item.
    OpenViewer(ItemId),
    /// Withdraws the viewer request. Does nothing for an unknown item.
    CloseViewer(ItemId),
    /// Resolves the item again under a new generation, whether or not its viewer is open: how an open item that failed
    /// (a live stream whose host was unset) tries again. Does nothing for an unknown item or one resolving.
    Resolve(ItemId),
    /// The files an item was read from changed. An item whose viewer is open on its Content only counts the change
    /// (see [`super::WorkspaceState::changed`]); any other resolves again under a new attempt, even while it resolves, since
    /// that attempt may have read the old files. Sent by the backend's own watcher, never by a seat.
    /// The entry ids name considered overlay files; the boolean marks changes belonging to the whole item.
    SourceChanged(ItemId, Vec<ContentId>, bool),
    /// Removes the item from the workspace with its resolution, its viewer request, its bookmarks and its reviewed
    /// marks. A result still resolving for it is dropped. Does nothing for an unknown item.
    Remove(ItemId),
    /// Names the item, which resolves nothing and keeps everything else. A blank label, or the item's default name,
    /// gives it the default name. Does nothing for an unknown item.
    RenameItem {
        /// The item.
        item: ItemId,
        /// The name the user entered.
        label: String,
    },
    /// Replaces the recipe and name of the item with `item`'s id, keeping its place, bookmarks, reviewed marks and lane
    /// matching. Does nothing for an unknown item, an item that cannot be edited (an unreadable one), or a recipe of
    /// another kind. An edit that changes nothing does nothing; a new name alone resolves nothing, and a new recipe
    /// resolves again, or takes `content` when the caller resolved it first, and forgets what was hidden in the item.
    EditItem {
        /// The item as it is to be: the id of the item to edit, its new name and recipe.
        item: Box<WorkspaceItem>,
        /// What a new recipe resolved to, when the caller resolved it before the edit.
        content: Option<Box<Content>>,
    },
    /// Hides or shows an entry or lane. Does nothing for a video's own entry or for a live stream.
    SetHidden {
        /// What to hide or show.
        target: HiddenRef,
        /// Whether it is hidden.
        hidden: bool,
    },
    /// Shows one lane of an entry, remembering the original visibility until restored.
    ShowOnlyLane(ContentId, String),
    /// Restores the entry's lanes as they were before the first Show only.
    RestoreLanes(ContentId),
    /// Sets how a lane matches its file's records to frames, in the item's recipe, so a saved workspace keeps it.
    /// Does nothing for an unknown item or a slot no entry of its resolved Content has, and resolves nothing: the
    /// Content does not depend on it.
    SetLaneMatching {
        /// The item.
        item: ItemId,
        /// The lane's slot, which names it in every entry.
        slot: String,
        /// The lane's matching.
        matching: MatchPolicy,
    },
    /// Sets or removes (`None`) the derived lane at `slot` of a video or playlist item and resolves it again; see
    /// `WorkspaceState::set_derived`.
    SetDerivedLane {
        /// The item.
        item: ItemId,
        /// The lane's slot; replaces the `slot` of `lane`.
        slot: String,
        /// The lane, or `None` to remove it.
        lane: Option<DerivedLane>,
    },
    /// Names the workspace as the user entered it; the file keeps its name. Ignored unless `epoch`
    /// is the state's, so a rename sent before a [`DocCommand::Replace`] does not name the replacement.
    RenameWorkspace {
        /// What the user typed.
        name: String,
        /// The `epoch` of the workspace it was typed for.
        epoch: u64,
    },
    /// Merges keys into `plugin`'s persisted view state (`None` removes a key). Ignored unless `epoch` is the state's,
    /// so a write sent before a [`DocCommand::Replace`] never lands on the replacement workspace.
    SetViewState {
        /// The plugin id whose state is updated.
        plugin: String,
        /// Keys to set (`Some`) or remove (`None`).
        values: BTreeMap<String, Option<serde_json::Value>>,
        /// The `epoch` of the workspace the write was made for.
        epoch: u64,
    },
    /// Makes `workspace` current: every item pending and resolving again, `open` and `hidden` empty, `epoch` + 1.
    /// `next_attempt` and `next_generation` keep counting up, so a [`super::ContentGen`] is never reused.
    Replace {
        /// The new workspace.
        workspace: Workspace,
        /// The file it belongs to.
        file: Option<HostPath>,
        /// What it is compared with.
        saved: Saved,
    },
    /// `workspace`, the snapshot that was written, is now saved in `file`. Edits made after the snapshot stay
    /// modified.
    MarkSaved {
        /// The snapshot that was written.
        workspace: Workspace,
        /// Where it was written.
        file: HostPath,
    },
    /// Dismisses the Keep/Discard offer of a restored copy; does nothing otherwise.
    Keep,
    /// Changes the bookmarks or reviewed marks.
    Bookmarks(BookmarkCommand),
}
