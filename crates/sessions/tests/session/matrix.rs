//! The actions available to an Owner, a watcher, and a Guest before and during exploration.

use crate::{Rig, looking, pane, showing};
use sessions::{
    SeatMode,
    session::{Access, Axis, Can, Command, Control, Layout, Refusal, View, ViewerId, can},
};
use workspace::WorkspaceItem;
use workspace::store::{DocCommand, HiddenRef};

#[tokio::test(start_paused = true)]
async fn only_owners_can_change_the_document_read_host_files_and_control_sharing() {
    let rig = Rig::new();
    let (owner, guest) = rig.shared(Access::Watch);
    let (item, key) = rig.open_video(&owner, "a.mp4");
    let spare = rig.video("b.mp4");
    let changes = [
        Command::Content(DocCommand::AddItems {
            items: vec![spare.clone()],
            open: false,
        }),
        Command::Content(DocCommand::OpenViewer(spare.id)),
        Command::Content(DocCommand::SetHidden {
            target: HiddenRef::Entry(key.entry),
            hidden: true,
        }),
        Command::Content(DocCommand::CloseViewer(item)),
        Command::Content(DocCommand::EditItem {
            item: Box::new(WorkspaceItem { id: item, ..spare }),
            content: None,
        }),
        Command::Content(DocCommand::Resolve(item)),
        Command::Control(Control::SetAccess {
            access: Access::Watch,
        }),
        Command::Control(Control::SetPluginViews { enabled: true }),
        Command::Control(Control::RegenerateLink),
        Command::Control(Control::Stop),
    ];
    let share = Command::Control(Control::Share {
        access: Access::Explore,
    });
    let check_guest = |view| {
        assert_eq!(
            can(&guest.state(), guest.seat(), guest.lease()).unwrap(),
            Can {
                view,
                content: false,
                host: false,
                control: false
            }
        );
        for cmd in changes.iter().chain([&share]) {
            assert_eq!(
                guest.command(cmd.clone()).err(),
                Some(Refusal::NotAllowed),
                "{cmd:?}"
            );
        }
    };

    check_guest(false);
    assert_eq!(
        guest.command(Command::Follow).err(),
        Some(Refusal::NotAllowed)
    );
    owner
        .command(Command::Control(Control::SetAccess {
            access: Access::Explore,
        }))
        .unwrap();
    check_guest(true);
    guest.command(Command::Follow).unwrap();
    guest.view(showing(item), 1).unwrap();
    assert_eq!(
        guest.state().seats[&guest.seat()].mode(),
        SeatMode::Exploring
    );
    check_guest(true);
    guest.command(Command::Follow).unwrap();
    assert_eq!(
        guest.state().seats[&guest.seat()].mode(),
        SeatMode::Following
    );

    assert_eq!(
        can(&owner.state(), owner.seat(), owner.lease()).unwrap(),
        Can {
            view: true,
            content: true,
            host: true,
            control: true
        }
    );
    // Stop before starting a fresh share. AlreadySharing would not prove success.
    for cmd in changes.into_iter().chain([share]) {
        owner.command(cmd).unwrap();
    }
    let state = owner.state();
    assert!(state.doc.workspace.open.contains(&spare.id));
    assert!(!state.doc.workspace.open.contains(&item));
    assert!(!state.seats.contains_key(&guest.seat()));
    assert_eq!(state.sharing.as_ref().unwrap().access, Access::Explore);
}

#[tokio::test(start_paused = true)]
async fn an_explorers_view_changes_without_moving_the_presenter() {
    let rig = Rig::new();
    let (owner, guest) = rig.shared(Access::Explore);
    let (item, _) = rig.open_video(&owner, "a.mp4");
    let presenter = owner.state().presenter.clone();
    assert_eq!(presenter.active, Some(ViewerId(1)));
    let mut view = showing(item);
    for (seq, open) in [(1, false), (2, true)] {
        view.sidebar.open = open;
        guest.view(view.clone(), seq).unwrap();
        let state = guest.state();
        let own = state.seats[&guest.seat()].view.as_ref().unwrap();
        assert_eq!(own.sidebar.open, open);
        assert_eq!(state.presenter, presenter);
    }
}

#[tokio::test(start_paused = true)]
async fn a_window_can_show_eight_panes_but_not_nine() {
    let rig = Rig::new();
    let (owner, _guest) = rig.shared(Access::Watch);
    let (item, _) = rig.open_video(&owner, "a.mp4");
    let panes = |count: u32| View {
        viewers: (1..=count)
            .map(|id| (ViewerId(id), looking(item)))
            .collect(),
        layout: Some((2..=count).fold(*pane(1), |first, viewer| Layout::Split {
            axis: Axis::Row,
            share: 5000,
            first: Box::new(first),
            second: pane(viewer),
        })),
        ..View::default()
    };
    owner.view(panes(8), 2).unwrap();
    let accepted = owner.state().presenter.clone();
    assert_eq!(accepted.layout.as_ref().unwrap().viewers().len(), 8);
    assert_eq!(owner.view(panes(9), 3), Err(Refusal::Invalid));
    assert_eq!(owner.state().presenter, accepted);
}
