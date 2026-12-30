//! Recovery copies in awkward spots: a saved file that is gone, a copy that is left behind, cannot be deleted, or is
//! pushed out of the recents by other windows.

use crate::session_client;
use crate::workspace_session;

use ax_devil::session::Launch;
use serde_json::json;
use session_client::Socket;
use std::path::{Path, PathBuf};
use workspace_files::SUFFIX;
use workspace_session::*;

/// One saved video and an unsaved second video, ready for the next launch.
async fn saved_with_changes(folder: &Path) -> (PathBuf, PathBuf) {
    let saved = folder.join(format!("gate{SUFFIX}"));
    let mut owner = Socket::own(&backend(folder, None).await, None).await;
    owner.say(add_video(1)).await;
    owner
        .say(workspace(2, json!({"type": "save", "path": saved})))
        .await;
    assert_eq!(ack(&mut owner, 2).await["status"], "ok");
    (saved, leave_with_edit(&mut owner, folder).await)
}

async fn restore(folder: &Path) -> (Socket, u64) {
    let address = backend(folder, Some(Launch::Restore)).await;
    let mut window = Socket::own(&address, None).await;
    let recovered = doc(&mut window, |ws| ws["recovered"] == true).await;
    (window, recovered["epoch"].as_u64().unwrap())
}

#[tokio::test]
async fn discarding_changes_whose_saved_file_is_gone_keeps_them_until_it_can_be_reopened() {
    let folder = tempfile::tempdir().unwrap();
    let (saved, copy) = saved_with_changes(folder.path()).await;
    let away = folder.path().join("away");
    std::fs::rename(&saved, &away).unwrap();

    let (mut window, epoch) = restore(folder.path()).await;
    let discard = |seq| workspace(seq, json!({"type": "discard", "epoch": epoch}));
    window.say(discard(1)).await;
    assert_eq!(ack(&mut window, 1).await["error"]["code"], "FileNotFound");
    assert_eq!(items_in(&copy), Some(2));

    // The edits are still there, and the copy goes only once the saved file reopens.
    std::fs::rename(&away, &saved).unwrap();
    window.say(discard(2)).await;
    let (outcome, reopened) = settle(&mut window, 2, |ws| ws["recovered"] == false).await;
    assert_eq!(outcome, json!({"status": "ok"}));
    assert_eq!(reopened["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(reopened["modified"], false);
    assert!(copies(folder.path()).is_empty());
}

#[tokio::test]
async fn recovery_choices_apply_only_to_the_offer_the_owner_saw() {
    let folder = tempfile::tempdir().unwrap();
    let (_, copy) = saved_with_changes(folder.path()).await;
    let other = copy.with_file_name(format!("another{SUFFIX}"));
    std::fs::copy(&copy, &other).unwrap();
    let address = backend(folder.path(), Some(Launch::Restore)).await;
    let (mut first, mut second) = owners(&address).await;
    let old = doc(&mut first, |ws| {
        ws["items"][0]["resolution"]["status"] == "Resolved"
    })
    .await;
    assert_eq!(old["recovered"], true);
    let prior = |seq, kind: &str| workspace(seq, json!({"type": kind, "epoch": old["epoch"]}));

    // Opening a viewer and resolving the file leave the offer intact.
    let open = json!({"type": "openViewer", "item": old["items"][0]["id"]});
    second
        .say(crate::session_socket::command(
            1,
            json!({"type": "content", "command": open}),
        ))
        .await;
    let (opened, viewed) = settle(&mut second, 1, |ws| {
        ws["items"][0]["open"] == true && ws["items"][0]["resolution"]["status"] == "Resolved"
    })
    .await;
    assert_eq!(opened["status"], "ok");
    assert_eq!(viewed["recovered"], true);

    // An acknowledged edit by another Owner must survive a late Discard even within this epoch.
    second.say(add_video(2)).await;
    let (added, edited) = settle(&mut second, 2, |ws| {
        ws["items"].as_array().map(Vec::len) == Some(3)
    })
    .await;
    assert_eq!(added["status"], "ok");
    assert_eq!(edited["epoch"], old["epoch"]);
    first.say(prior(1, "discard")).await;
    let refused = ack(&mut first, 1).await;
    assert_eq!(refused["error"]["code"], "InvalidRequest", "{refused}");
    assert_eq!(edited["recovered"], false);
    assert_eq!(edited["modified"], true);

    // A different recovery with identical original content gets its own offer.
    second
        .say(workspace(3, json!({"type": "open", "path": other})))
        .await;
    let (opened, current) = settle(&mut second, 3, |ws| {
        ws["recovered"] == true && ws["epoch"] != old["epoch"]
    })
    .await;
    assert_eq!(opened["status"], "ok");
    assert_eq!(items_in(&copy), Some(3));
    for (seq, choice) in [(2, "keep"), (3, "discard")] {
        first.say(prior(seq, choice)).await;
        assert_eq!(
            ack(&mut first, seq).await["error"]["code"],
            "InvalidRequest"
        );
    }

    // Even at the right epoch, a Discard after Keep cannot erase the changes.
    let choice = |seq, kind: &str| workspace(seq, json!({"type": kind, "epoch": current["epoch"]}));
    second.say(choice(4, "keep")).await;
    assert_eq!(ack(&mut second, 4).await["status"], "ok");
    first.say(choice(4, "discard")).await;
    assert_eq!(ack(&mut first, 4).await["error"]["code"], "InvalidRequest");
    assert_eq!(items_in(&other), Some(2));
}

#[tokio::test]
async fn opening_a_file_after_its_unsaved_changes_means_the_next_launch_does_not_restore_them() {
    let folder = tempfile::tempdir().unwrap();
    let (saved, copy) = saved_with_changes(folder.path()).await;

    // A window restores the copy, then opens the file itself, which leaves the copy behind.
    let (mut window, _) = restore(folder.path()).await;
    let open = json!({"type": "open", "path": saved.display().to_string()});
    window.say(workspace(1, open)).await;
    assert_eq!(ack(&mut window, 1).await, json!({"status": "ok"}));
    assert_eq!(newest_recent(folder.path()), Some(saved));
    assert_eq!(items_in(&copy), Some(2));

    let address = backend(folder.path(), Some(Launch::Restore)).await;
    let mut next = Socket::own(&address, None).await;
    let started = doc(&mut next, |_| true).await;
    assert_eq!(
        (&started["items"], &started["recovered"]),
        (&json!([]), &json!(false))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_discarded_copy_that_cannot_be_deleted_is_not_restored_by_the_next_launch() {
    use std::os::unix::fs::PermissionsExt;
    let folder = tempfile::tempdir().unwrap();
    let (saved, copy) = saved_with_changes(folder.path()).await;
    let unsaved = workspace_files::RecoveryFolder::new(folder.path().join("unsaved"));

    // The copy can no longer be removed when it is discarded, and the window then closes.
    let mode = |mode| {
        let dir = folder.path().join("unsaved");
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    let (mut window, epoch) = restore(folder.path()).await;
    mode(0o500);
    if std::fs::File::create(folder.path().join("unsaved/probe")).is_ok() {
        mode(0o700);
        return; // running as a user the folder mode does not stop (root)
    }
    window
        .say(workspace(1, json!({"type": "discard", "epoch": epoch})))
        .await;
    let (outcome, _) = settle(&mut window, 1, |ws| ws["recovered"] == false).await;
    assert_eq!(outcome, json!({"status": "ok"}));
    window.say(json!({"type": "leave"})).await;
    // The closed window has let go of the copy, which is still there and not among the recents.
    eventually("the window to close", || unsaved.claim(&copy).is_ok()).await;
    mode(0o700);
    assert_eq!(newest_recent(folder.path()), Some(saved.clone()));

    let address = backend(folder.path(), Some(Launch::Restore)).await;
    let mut next = Socket::own(&address, None).await;
    let started = doc(&mut next, |_| true).await;
    assert_eq!(started["recovered"], false);
    assert_eq!(newest_recent(folder.path()), Some(saved));
}

#[tokio::test]
async fn a_copy_that_other_windows_pushed_out_of_the_recents_is_listed_again_before_it_is_left() {
    let folder = tempfile::tempdir().unwrap();
    let address = backend(folder.path(), None).await;
    let mut owner = Socket::own(&address, None).await;
    owner.say(add_video(1)).await;
    eventually("the recovery copy, listed", || {
        let copy = copies(folder.path()).pop();
        copy.as_deref().and_then(items_in) == Some(1) && newest_recent(folder.path()) == copy
    })
    .await;
    let copy = copies(folder.path()).remove(0);

    // Eight other workspaces opened elsewhere leave no room for the copy.
    for n in 0..8 {
        let other = folder.path().join(format!("other{n}{SUFFIX}"));
        recents(folder.path())
            .record(&other, u64::MAX / 2 + n)
            .unwrap();
    }
    assert!(
        recents(folder.path())
            .list()
            .iter()
            .all(|recent| recent.path != copy)
    );

    owner.say(workspace(2, json!({"type": "new"}))).await;
    assert_eq!(ack(&mut owner, 2).await, json!({"status": "ok"}));
    assert_eq!(newest_recent(folder.path()), Some(copy));
}
