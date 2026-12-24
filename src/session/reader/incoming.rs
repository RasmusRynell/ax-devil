use api_types::{DocCommand, SessionCommand, WorkspaceCommand, workspace::NewItem};
use sessions::session::{ItemInput, Operation};

/// Classify once, without looking up what the request names. Ticket releases precede stream authorization
/// inside the Session, so there is no preflight operation for them.
pub(super) struct Incoming {
    pub(super) command: SessionCommand,
    pub(super) operation: Option<Operation>,
}

impl From<SessionCommand> for Incoming {
    fn from(command: SessionCommand) -> Self {
        let operation = classify(&command);
        Self { command, operation }
    }
}

fn classify(command: &SessionCommand) -> Option<Operation> {
    use Operation as Op;
    Some(match command {
        SessionCommand::Content { command } => match command {
            DocCommand::AddItems { items, .. } => Op::add_items(items.iter().map(input)),
            // Both staged operations read host data, even if the resulting recipe names a live stream.
            DocCommand::AddResolved { .. } => Op::add_resolved(ItemInput::HostFile),
            DocCommand::EditResolved { .. } => Op::EDIT_RESOLVED,
            // Editing never uses a scan login: intake rejects a `found` address before any lookup.
            DocCommand::EditItem { new, .. } => Op::edit_item(match new {
                NewItem::Video { .. } => ItemInput::HostFile,
                NewItem::Live(_) => ItemInput::Recipe,
            }),
            DocCommand::OpenViewer { .. } => Op::OPEN_VIEWER,
            DocCommand::CloseViewer { .. } => Op::CLOSE_VIEWER,
            DocCommand::Resolve { .. } => Op::RESOLVE,
            DocCommand::Remove { .. } => Op::REMOVE,
            DocCommand::RenameItem { .. } => Op::RENAME_ITEM,
            DocCommand::SetHidden { .. }
            | DocCommand::ShowOnlyLane { .. }
            | DocCommand::RestoreLanes { .. } => Op::SET_HIDDEN,
            DocCommand::SetLaneMatching { .. } => Op::SET_LANE_MATCHING,
            DocCommand::SetDerivedLane { .. } => Op::SET_DERIVED_LANE,
            DocCommand::RenameWorkspace { .. } => Op::RENAME_WORKSPACE,
            DocCommand::Bookmark { .. } => Op::BOOKMARK,
            DocCommand::SetViewState { .. } => Op::SET_VIEW_STATE,
        },
        SessionCommand::Follow => Op::FOLLOW,
        SessionCommand::SetViewport { .. } => Op::SET_VIEWPORT,
        SessionCommand::SetOverlay { .. } => Op::SET_OVERLAY,
        SessionCommand::Control { .. } => Op::CONTROL,
        SessionCommand::RequestTicket { .. } => return None,
        SessionCommand::Workspace { command } => match command {
            WorkspaceCommand::New => Op::replace("workspace.new"),
            WorkspaceCommand::Open { .. } => Op::replace("workspace.open"),
            WorkspaceCommand::Save { .. } => Op::SAVE,
            WorkspaceCommand::Keep => Op::KEEP,
            WorkspaceCommand::Discard => Op::replace("workspace.discard"),
            WorkspaceCommand::ExportBookmarks { .. } => Op::EXPORT_BOOKMARKS,
        },
    })
}

fn input(new: &NewItem) -> ItemInput {
    match new {
        NewItem::Video { .. } => ItemInput::HostFile,
        NewItem::Live(stream) if stream.found.is_some() => ItemInput::Scan,
        NewItem::Live(_) => ItemInput::Recipe,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sessions::session::Scope;

    #[test]
    fn staged_tickets_and_bookmark_exports_require_files_even_without_a_file_recipe() {
        let id = foundation::ItemId::generate().to_string();
        for request in [
            json!({"type": "content", "command": {"type": "addResolved", "item": id}}),
            json!({"type": "content", "command": {"type": "editResolved", "item": id, "ticket": id}}),
            json!({"type": "workspace", "command": {"type": "exportBookmarks", "path": "/bookmarks.csv"}}),
        ] {
            let wire = serde_json::from_value(request.clone()).unwrap();
            assert_eq!(
                classify(&wire).map(|op| op.scope),
                Some(Scope::Host),
                "{request}"
            );
        }
    }

    #[test]
    fn a_batch_requires_the_strongest_input_even_when_it_is_not_first() {
        let recipe = json!({"type": "Live", "host": "camera.local"});
        let scan = json!({"type": "Live", "found": "192.0.2.1"});
        let video = json!({"type": "Video", "path": "/recording.mp4"});
        for (items, scope) in [
            (json!([recipe]), Scope::Content),
            (json!([recipe, scan]), Scope::Control),
            (json!([scan, video, recipe]), Scope::Host),
        ] {
            let wire = serde_json::from_value(json!({"type": "content",
                    "command": {"type": "addItems", "open": false, "items": items}}))
            .unwrap();
            assert_eq!(classify(&wire).map(|op| op.scope), Some(scope), "{items}");
        }
    }
}
