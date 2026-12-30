use super::*;
use crate::BookmarkTarget;
use foundation::{BookmarkId, MediaTime};

#[test]
fn removing_an_item_closes_its_viewer_and_clears_only_its_resolution_and_marks() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("gate.mp4");
    std::fs::write(&file, "x").unwrap();
    let (kept, removed) = (item(&file), item(&file));
    let (kept_id, removed_id) = (kept.id, removed.id);
    let mut state = WorkspaceState::default();
    for video in [kept, removed] {
        let id = video.id;
        let (pending, jobs) = add(&state, vec![video], true);
        state = finish(&pending, &jobs[0]);
        let entry = content_id(&state, id);
        let marks = [
            BookmarkCommand::Add {
                id: BookmarkId::generate(),
                item: id,
                entry,
                frame: 3,
                time: MediaTime(120_000),
            },
            BookmarkCommand::SetReviewed {
                target: BookmarkTarget {
                    item: id,
                    entry: None,
                },
                reviewed: true,
            },
        ];
        for mark in marks {
            state = apply(&state, DocCommand::Bookmarks(mark)).0;
        }
    }
    assert_eq!(state.open, HashSet::from([kept_id, removed_id]));
    assert_eq!(state.workspace.bookmarks.len(), 2);
    assert_eq!(state.workspace.reviewed.len(), 2);

    let (gone, jobs) = apply(&state, DocCommand::Remove(removed_id));

    assert!(jobs.is_empty());
    assert_eq!(gone.workspace.items, state.workspace.items[..1]);
    assert_eq!(gone.open, HashSet::from([kept_id]));
    assert_eq!(gone.resolutions.len(), 1);
    assert_eq!(gone.resolutions[&kept_id], state.resolutions[&kept_id]);
    let bookmarked: Vec<_> = gone
        .workspace
        .bookmarks
        .iter()
        .map(|b| b.target.item)
        .collect();
    let reviewed: Vec<_> = gone.workspace.reviewed.iter().map(|t| t.item).collect();
    assert_eq!((bookmarked, reviewed), (vec![kept_id], vec![kept_id]));
    let (again, _) = apply(&gone, DocCommand::Remove(removed_id));
    assert_eq!(again, gone, "removing it twice changes nothing");
}
