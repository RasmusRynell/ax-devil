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
            WorkspaceCommand::Keep { .. } => Op::KEEP,
            WorkspaceCommand::Discard { .. } => Op::replace("workspace.discard"),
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
