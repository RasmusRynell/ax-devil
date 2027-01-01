use super::*;
use crate::{Bookmark, BookmarkKind, BookmarkTarget, Content, ContentId};
use foundation::{BookmarkId, MediaTime};

fn playlist() -> (WorkspaceState, ItemId, tempfile::TempDir) {
    let folder = tempfile::tempdir().unwrap();
    for name in ["SEQ-01", "SEQ-02"] {
        std::fs::create_dir_all(folder.path().join(name).join("gt")).unwrap();
        std::fs::write(folder.path().join(name).join("gt/gt.txt"), "").unwrap();
        std::fs::write(
            folder.path().join(name).join("seqinfo.ini"),
            "[Sequence]\nframeRate=25\nseqLength=10\nimWidth=64\nimHeight=48\n",
        )
        .unwrap();
    }
    let mut settings = serde_json::Map::new();
    settings.insert("root".into(), folder.path().display().to_string().into());
    let playlist =
        crate::intake::playlist("mot_challenge", settings, &Handlers::built_in()).unwrap();
    let id = playlist.id;
    let (state, jobs) = add(&WorkspaceState::default(), vec![playlist], false);
    let state = finish(&state, &jobs[0]);
    (state, id, folder)
}

#[test]
fn a_playlist_listing_its_entries_in_another_order_keeps_each_mark_on_its_entry() {
    let (state, id, _folder) = playlist();
    // A different frame on each entry, so a mark that moved to the other entry shows.
    let mark = |state: &WorkspaceState, entry: &str, frame| {
        let command = BookmarkCommand::Add {
            id: BookmarkId::generate(),
            item: id,
            entry: ContentId::of_entry(&id, "mot_challenge", entry),
            frame,
            time: MediaTime::from_us(120_000),
        };
        apply(state, DocCommand::Bookmarks(command)).0
    };
    let state = mark(&mark(&state, "SEQ-02", 7), "SEQ-01", 3);
    let before = bookmark_groups(&state);
    assert_eq!(before.len(), 2);

    let (state, jobs) = apply(&state, DocCommand::Resolve(id));
    let Ok(Content::Playlist(mut reordered)) = resolve(
        &jobs[0],
        &Handlers::built_in(),
        &Environment::of_process(),
        &CancelToken::new(),
    ) else {
        panic!("the playlist resolves again");
    };
    reordered.entries.reverse();
    let state = complete(
        &state,
        id,
        jobs[0].attempt,
        Ok(Content::Playlist(reordered)),
    );

    let mut after = bookmark_groups(&state);
    after.reverse();
    assert_eq!(
        before, after,
        "the groups follow the entries, each with its own marks, none missing"
    );
}

#[test]
fn playlist_groups_follow_the_entries_and_an_entry_that_left_is_missing_and_last() {
    let (state, id, _folder) = playlist();
    let add = |state: &WorkspaceState, entry: &str| {
        let mark = || (BookmarkId::generate(), 3, MediaTime::from_us(120_000));
        let command = BookmarkCommand::AddMissing {
            item: id,
            entry: ContentId::of_entry(&id, "mot_challenge", entry),
            frames: vec![mark(), mark()],
        };
        apply(state, DocCommand::Bookmarks(command)).0
    };
    let state = add(&add(&state, "SEQ-02"), "SEQ-01");
    assert_eq!(
        state.workspace.bookmarks.len(),
        2,
        "one mark per frame and entry"
    );
    assert_eq!(add(&state, "SEQ-01"), state, "keep an existing bookmark");
    assert_eq!(
        add(&state, "SEQ-09"),
        state,
        "an entry the playlist lacks is refused"
    );
    let mut state = state;
    state.workspace.bookmarks.push(Bookmark {
        id: BookmarkId::generate(),
        target: BookmarkTarget {
            item: id,
            entry: Some("mot_challenge/SEQ-00".into()),
        },
        frame: 1,
        time: MediaTime::ZERO,
        kind: BookmarkKind::Note,
        note: String::new(),
    });

    let listed = bookmark_groups(&state);

    let shown: Vec<(&str, bool)> = listed
        .iter()
        .map(|group| (group.entry.as_str(), group.standing == Standing::Missing))
        .collect();
    assert_eq!(
        shown,
        [
            ("SEQ-01", false),
            ("SEQ-02", false),
            ("mot_challenge/SEQ-00", true)
        ]
    );
    assert_eq!(
        listed[0].target.entry.as_deref(),
        Some("mot_challenge/SEQ-01")
    );
}
