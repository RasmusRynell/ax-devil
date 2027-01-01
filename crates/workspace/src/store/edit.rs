//! Naming and editing an item in place: its id, place, bookmarks and reviewed marks stay.

use crate::{Content, DerivedLane, ItemId, Source, WorkspaceItem, derived::append_derived};
use foundation::UserError;

use crate::store::{ContentGen, Resolution, ResolveJob, WorkspaceState};

impl WorkspaceState {
    /// Names `item` `label` (see [`crate::store::DocCommand::RenameItem`]), which the sender has already normalized with
    /// `crate::intake::with_label_as` in its own environment: the store knows none.
    pub(crate) fn rename(&mut self, item: ItemId, label: &str) {
        if let Some(existing) = self.workspace.items.iter_mut().find(|i| i.id == item) {
            existing.label = label.trim().to_owned();
        }
    }

    /// Returns the next map for `plugin` after applying `values`, or `None` when the plugin id or any key is invalid,
    /// adding `plugin` would exceed [`crate::workspace::MOST_VIEW_STATE_PLUGINS`], or the merged JSON would exceed
    /// [`crate::workspace::MOST_VIEW_STATE_BYTES`].
    fn merge_view_state(
        &self,
        plugin: &str,
        values: &std::collections::BTreeMap<String, Option<serde_json::Value>>,
    ) -> Option<std::collections::BTreeMap<String, serde_json::Value>> {
        use crate::workspace::{
            MOST_VIEW_STATE_BYTES, MOST_VIEW_STATE_PLUGINS, valid_plugin_id, valid_state_key,
        };
        if !valid_plugin_id(plugin) {
            return None;
        }
        let mut merged = self
            .workspace
            .view_state
            .get(plugin)
            .cloned()
            .unwrap_or_default();
        for (key, value) in values {
            if !valid_state_key(key) {
                return None;
            }
            match value {
                Some(v) => {
                    merged.insert(key.clone(), v.clone());
                }
                None => {
                    merged.remove(key);
                }
            }
        }
        if merged.is_empty() {
            return Some(merged);
        }
        if !self.workspace.view_state.contains_key(plugin)
            && self.workspace.view_state.len() >= MOST_VIEW_STATE_PLUGINS
        {
            return None;
        }
        if serde_json::to_vec(&merged).is_ok_and(|bytes| bytes.len() <= MOST_VIEW_STATE_BYTES) {
            Some(merged)
        } else {
            None
        }
    }

    /// Whether [`crate::store::DocCommand::SetViewState`] with `plugin` and `values` satisfies the workspace's
    /// plugin-id, key, plugin-count, and byte-size limits.
    pub fn can_set_view_state(
        &self,
        plugin: &str,
        values: &std::collections::BTreeMap<String, Option<serde_json::Value>>,
    ) -> bool {
        self.merge_view_state(plugin, values).is_some()
    }

    /// Merges `values` into `plugin`'s persisted view state (`None` removes a key). Drops invalid plugin ids, invalid
    /// keys, or updates that would push the plugin's state past [`crate::workspace::MOST_VIEW_STATE_BYTES`] or exceed
    /// [`crate::workspace::MOST_VIEW_STATE_PLUGINS`].
    pub(crate) fn set_view_state(
        &mut self,
        plugin: &str,
        values: std::collections::BTreeMap<String, Option<serde_json::Value>>,
    ) {
        let Some(merged) = self.merge_view_state(plugin, &values) else {
            return;
        };
        if merged.is_empty() {
            self.workspace.view_state.remove(plugin);
            return;
        }
        if self.workspace.view_state.get(plugin) != Some(&merged) {
            self.workspace.view_state.insert(plugin.to_owned(), merged);
        }
    }

    /// Replaces the item with `item`'s id by `item`, and returns the job that resolves it when its recipe changed and
    /// no `content` came with it (see [`crate::store::DocCommand::EditItem`]).
    pub(crate) fn edit(
        &mut self,
        mut item: WorkspaceItem,
        content: Option<Box<Content>>,
    ) -> Result<Option<ResolveJob>, UserError> {
        let same_kind = |existing: &WorkspaceItem| {
            matches!(
                (&existing.recipe.source, &item.recipe.source),
                (Source::Video(_), Source::Video(_))
                    | (Source::Playlist(_), Source::Playlist(_))
                    | (Source::Live(_), Source::Live(_))
            )
        };
        let Some(at) = self
            .workspace
            .items
            .iter()
            .position(|existing| existing.id == item.id && same_kind(existing))
        else {
            return Ok(None);
        };
        let existing = &self.workspace.items[at];
        item.recipe.lane_matching = existing.recipe.lane_matching.clone();
        item.recipe.derived = existing.recipe.derived.clone();
        let mut job = None;
        if item.recipe != existing.recipe {
            match content {
                Some(mut content) => {
                    // Staging resolves the new source before it knows the target item's derived lanes.
                    append_derived(&item.id, &mut content, &item.recipe.derived)?;
                    self.next_generation += 1;
                    self.changed.remove(&item.id);
                    self.reloads.remove(&item.id);
                    self.resolutions.insert(
                        item.id,
                        Resolution::Resolved {
                            content: *content,
                            generation: ContentGen(self.next_generation),
                        },
                    );
                }
                None => job = Some(self.start(&item)),
            }
            // A new recipe starts the item's entries and lanes over, as its resolver says; after `start`, which pins.
            self.forget_hidden(&item.id);
        }
        self.workspace.items[at] = item;
        Ok(job)
    }

    /// Sets the derived lane at `slot` of `item` to `lane` (its slot becomes `slot`), or removes it for `None` (see
    /// [`crate::store::DocCommand::SetDerivedLane`]), and returns the job that resolves the item again. Changes
    /// nothing for an item that is not a video or playlist, or when `lane` reads itself or a derived lane after it.
    pub(crate) fn set_derived(
        &mut self,
        item: ItemId,
        slot: &str,
        lane: Option<DerivedLane>,
    ) -> Option<ResolveJob> {
        let existing = self.workspace.items.iter().find(|i| i.id == item)?;
        if !matches!(
            existing.recipe.source,
            Source::Video(_) | Source::Playlist(_)
        ) {
            return None;
        }
        let mut derived = existing.recipe.derived.clone();
        let at = derived.iter().position(|d| d.slot == slot);
        match (lane, at) {
            (Some(mut lane), at) => {
                lane.slot = slot.to_owned();
                let built_after = &derived[at.unwrap_or(derived.len())..];
                if lane.lanes.values().any(|input| {
                    input == slot || built_after.iter().any(|later| later.slot == *input)
                }) {
                    return None;
                }
                match at {
                    Some(at) => derived[at] = lane,
                    None => derived.push(lane),
                }
            }
            (None, Some(at)) => {
                derived.remove(at);
            }
            (None, None) => return None,
        }
        let existing = self.workspace.items.iter_mut().find(|i| i.id == item)?;
        if existing.recipe.derived == derived {
            return None;
        }
        existing.recipe.derived = derived;
        let existing = existing.clone();
        let job = self.start(&existing);
        self.forget_hidden(&item);
        Some(job)
    }
}
