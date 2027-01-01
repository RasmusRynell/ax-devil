//! What a seat can ask for, the scope each ask needs, and what each does to the state.

use super::{
    Access, ContentRef, ItemInput, JobOwner, Lease, Operation, Refusal, SeatId, SessionState,
    Sharing, SharingGen, Use,
    authorize::{Standing, standing},
    jobs::{Work, spawn},
    layout::ViewerId,
    state::Doc,
    streams,
    transition::{Effects, Fresh},
    views::{Overlay, View, Viewport},
};
use crate::JoinLink;
use foundation::ErrorCode;
use serde::Deserialize;
use std::sync::Arc;
use ts_rs::TS;
use workspace::store::{DocCommand, WorkspaceState, apply};

/// What a command needs a seat to be allowed to do. [`Command::needs`] decides it for every command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    /// Change what a window shows.
    View,
    /// Drop the seat's own view and show the presenter's again.
    Follow,
    /// Change the Doc's content.
    Content,
    /// Read the host's files. Only an Owner seat may.
    Host,
    /// Change who the session is shared with.
    Control,
}

/// An Owner seat's control of sharing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(rename = "ControlCommand")]
pub enum Control {
    /// "Start sharing": Guests may join, with `access`.
    Share {
        /// What every Guest may do.
        access: Access,
    },
    /// Change what every Guest may do.
    SetAccess {
        /// What every Guest may do.
        access: Access,
    },
    /// Change whether Guests see the Owner's plugins, read-only.
    SetPluginViews {
        /// Whether they do.
        enabled: bool,
    },
    /// Replace the join link; seats already in stay.
    RegenerateLink,
    /// Stop sharing: every Guest is removed. The Session and its Owner seats continue.
    Stop,
}

/// A change a seat asks for, settled by its own acknowledgement. Changes to a seat's view travel the View lane
/// instead.
#[derive(Clone, Debug)]
pub enum Command {
    /// Change the Doc.
    Content(DocCommand),
    /// Go back to following the presenter.
    Follow,
    /// Change what one viewer of the seat's current view shows of its video. It is applied to the view as it is
    /// now: the Presenter View for an Owner seat, the seat's own for a Guest, which a following Guest starts.
    SetViewport {
        /// The viewer.
        viewer: ViewerId,
        /// The part of the video; absent for the whole frame.
        viewport: Option<Viewport>,
    },
    /// Turn an overlay on or off in the seat's current view, as for [`Command::SetViewport`].
    SetOverlay {
        /// The overlay.
        overlay: Overlay,
        /// Whether it is on afterwards.
        shown: bool,
    },
    /// Change sharing.
    Control(Control),
    /// Ask for a ticket to receive a stream.
    RequestTicket(ContentRef, Vec<ViewerId>),
}

impl Command {
    /// What this command needs. The exhaustive match makes a new command pick its scope.
    pub fn needs(&self) -> Use<'_> {
        let operation = match self {
            Self::Content(command) => content_operation(command),
            Self::Follow => Operation::FOLLOW,
            Self::SetViewport { .. } => Operation::SET_VIEWPORT,
            Self::SetOverlay { .. } => Operation::SET_OVERLAY,
            Self::Control(_) => Operation::CONTROL,
            Self::RequestTicket(key, _) => return Use::Stream(key),
        };
        Use::Command(operation.scope)
    }
}

fn content_operation(command: &DocCommand) -> Operation {
    match command {
        DocCommand::AddItems { items, .. } => Operation::add_items(
            items
                .iter()
                .map(|item| ItemInput::from_source(&item.recipe.source)),
        ),
        DocCommand::AddResolved { item, .. } => {
            Operation::add_resolved(ItemInput::from_source(&item.recipe.source))
        }
        DocCommand::EditItem { item, .. } => {
            Operation::edit_item(ItemInput::from_source(&item.recipe.source))
        }
        DocCommand::Replace { .. } => Operation::replace("workspace.replace"),
        DocCommand::MarkSaved { .. } => Operation::SAVE,
        DocCommand::SetDerivedLane { .. } => Operation::SET_DERIVED_LANE,
        DocCommand::SetViewState { .. } => Operation::SET_VIEW_STATE,
        DocCommand::OpenViewer(_) => Operation::OPEN_VIEWER,
        DocCommand::CloseViewer(_) => Operation::CLOSE_VIEWER,
        DocCommand::Resolve(_) => Operation::RESOLVE,
        DocCommand::SourceChanged(..) => Operation::SOURCE_CHANGED,
        DocCommand::Remove(_) => Operation::REMOVE,
        DocCommand::RenameItem { .. } => Operation::RENAME_ITEM,
        DocCommand::SetHidden { .. }
        | DocCommand::ShowOnlyLane(..)
        | DocCommand::RestoreLanes(_) => Operation::SET_HIDDEN,
        DocCommand::SetLaneMatching { .. } => Operation::SET_LANE_MATCHING,
        DocCommand::RenameWorkspace { .. } => Operation::RENAME_WORKSPACE,
        DocCommand::Bookmarks(_) => Operation::BOOKMARK,
        DocCommand::Keep => Operation::KEEP,
    }
}

/// Applies `command`, already authorized for `seat` at `lease`.
pub(super) fn run(
    next: &mut SessionState,
    fx: &mut Effects,
    seat: SeatId,
    lease: Lease,
    command: Command,
    fresh: &Fresh,
) -> Result<(), Refusal> {
    match command {
        Command::Content(command) => {
            if let DocCommand::SetViewState {
                plugin,
                values,
                epoch,
            } = &command
                && *epoch == next.doc.workspace.epoch
                && !next.doc.workspace.can_set_view_state(plugin, values)
            {
                return Err(Refusal::Invalid);
            }
            content(next, fx, command)
        }
        Command::Follow => {
            follow(next, seat);
            Ok(())
        }
        Command::SetViewport { viewer, viewport } => {
            set_viewport(next, seat, lease, viewer, viewport)
        }
        Command::SetOverlay { overlay, shown } => set_overlay(next, seat, lease, overlay, shown),
        Command::Control(control) => self::control(next, control, fresh),
        Command::RequestTicket(key, _) => streams::request(next, fx, seat, lease, key, fresh),
    }
}

/// Replaces the workspace with `workspace` and counts the change; nothing changes when it is equal.
pub(super) fn set_workspace(next: &mut SessionState, workspace: WorkspaceState) {
    if workspace != next.doc.workspace {
        next.doc = Arc::new(Doc { workspace });
        next.doc_rev += 1;
    }
}

pub(super) fn content(
    next: &mut SessionState,
    fx: &mut Effects,
    command: DocCommand,
) -> Result<(), Refusal> {
    let (workspace, jobs) =
        apply(&next.doc.workspace, command).map_err(|error| match error.code {
            ErrorCode::OverlayInvalid => Refusal::LaneNameConflict,
            _ => Refusal::Invalid,
        })?;
    set_workspace(next, workspace);
    for job in jobs {
        let owner = JobOwner::Doc {
            item: job.item,
            attempt: job.attempt,
        };
        spawn(next, fx, owner, Work::Resolve(job));
    }
    Ok(())
}

/// Back to the presenter's view. Authorized only for a seat that follows or explores, so there is nothing to refuse.
fn follow(next: &mut SessionState, seat: SeatId) {
    if let Some(seat) = Arc::make_mut(&mut next.seats).get_mut(&seat) {
        seat.view = None;
    }
}

/// Sets `viewport` on `viewer` of the view the seat shows now. A viewer the view does not have is left alone.
fn set_viewport(
    next: &mut SessionState,
    seat: SeatId,
    lease: Lease,
    viewer: ViewerId,
    viewport: Option<Viewport>,
) -> Result<(), Refusal> {
    let viewport = viewport.and_then(Viewport::settled);
    change_view(next, seat, lease, |view| {
        let Some(shown) = view.viewers.get_mut(&viewer) else {
            return false;
        };
        let changed = shown.viewport != viewport;
        shown.viewport = viewport;
        changed
    })
}

/// Turns `overlay` on or off in the view the seat shows now.
fn set_overlay(
    next: &mut SessionState,
    seat: SeatId,
    lease: Lease,
    overlay: Overlay,
    shown: bool,
) -> Result<(), Refusal> {
    change_view(next, seat, lease, |view| {
        let overlays = view.overlays.with(overlay, shown);
        let changed = overlays != view.overlays;
        view.overlays = overlays;
        changed
    })
}

/// Applies `edit`, which says whether it changed anything, to the view the seat shows now, which is never taken from
/// the client: a seat that follows starts exploring with a copy of the presenter's. An Owner seat's change is the
/// Presenter View's next one.
fn change_view(
    next: &mut SessionState,
    seat: SeatId,
    lease: Lease,
    edit: impl FnOnce(&mut View) -> bool,
) -> Result<(), Refusal> {
    let standing = standing(next, seat, lease)?;
    let own = next.seats.get(&seat).and_then(|seat| seat.view.clone());
    let mut view = View::clone(own.as_ref().unwrap_or(&next.presenter));
    if !edit(&mut view) {
        return Ok(());
    }
    match standing {
        Standing::Owner => {
            next.presenter = Arc::new(view);
            next.presenter_rev += 1;
            next.presenter_by = Some(seat);
        }
        Standing::Following | Standing::Exploring => {
            if let Some(seat) = Arc::make_mut(&mut next.seats).get_mut(&seat) {
                seat.view = Some(Arc::new(view));
            }
        }
        // Refused by `authorize`.
        Standing::Watching => {}
    }
    Ok(())
}

fn control(next: &mut SessionState, control: Control, fresh: &Fresh) -> Result<(), Refusal> {
    match control {
        Control::Share { access } => {
            if next.sharing.is_some() {
                return Err(Refusal::AlreadySharing);
            }
            next.next_sharing += 1;
            next.sharing = Some(Sharing {
                generation: SharingGen(next.next_sharing),
                access,
                link: JoinLink {
                    session: next.id,
                    secret: fresh.secret.clone(),
                },
                plugin_views: false,
            });
        }
        Control::SetAccess { access } => {
            next.sharing.as_mut().ok_or(Refusal::NotSharing)?.access = access;
            if access == Access::Watch {
                // Guests only follow.
                for seat in Arc::make_mut(&mut next.seats).values_mut() {
                    seat.view = None;
                }
            }
        }
        Control::SetPluginViews { enabled } => {
            next.sharing
                .as_mut()
                .ok_or(Refusal::NotSharing)?
                .plugin_views = enabled;
        }
        Control::RegenerateLink => {
            let sharing = next.sharing.as_mut().ok_or(Refusal::NotSharing)?;
            sharing.link.secret = fresh.secret.clone();
        }
        Control::Stop => {
            next.sharing.take().ok_or(Refusal::NotSharing)?;
            Arc::make_mut(&mut next.seats).retain(|_, seat| seat.kind.sharing().is_none());
        }
    }
    Ok(())
}
