use super::*;

#[test]
fn only_a_content_or_entry_id_deserializes() {
    let item = ItemId::generate();
    for id in [
        ContentId::of_item(&item),
        ContentId::of_playlist(&item, "Runs"),
        ContentId::of_entry(&item, "Runs", "SEQ-01"),
    ] {
        let text = serde_json::to_value(&id).unwrap();
        assert_eq!(serde_json::from_value::<ContentId>(text).unwrap(), id);
    }
    for bad in ["", "SEQ-01", "not-an-item/SEQ-01", &format!("{item}/")] {
        assert!(
            serde_json::from_value::<ContentId>(bad.into()).is_err(),
            "{bad:?}"
        );
    }
}

fn playlist(name: &str, entries: &[&str]) -> handler_api::ResolvedPlaylist {
    handler_api::ResolvedPlaylist {
        key: name.into(),
        name: name.into(),
        entries: entries
            .iter()
            .map(|entry| handler_api::ResolvedEntry {
                key: (*entry).into(),
                name: (*entry).into(),
                video: VideoRef::File(format!("/{entry}.mp4").into()),
                overlays: Vec::new(),
                starts_hidden: false,
                lanes_starting_hidden: Vec::new(),
                metadata: Default::default(),
            })
            .collect(),
        matches: None,
        sequence_groups: None,
        metadata: Default::default(),
    }
}

fn build(playlists: Vec<handler_api::ResolvedPlaylist>) -> Result<PlaylistContent, UserError> {
    let resolved = ResolvedPlaylists {
        playlists,
        warnings: Vec::new(),
    };
    playlist_content(&ItemId::generate(), "Runs", resolved)
}

#[test]
fn a_playlist_rebound_to_another_item_has_the_ids_it_would_have_been_resolved_with() {
    let resolved = || ResolvedPlaylists {
        playlists: vec![playlist("run", &["a", "b"]), playlist("x/y", &["z"])],
        warnings: Vec::new(),
    };
    let (first, second) = (ItemId::generate(), ItemId::generate());
    let content = playlist_content(&first, "Runs", resolved()).unwrap();
    assert_eq!(
        content.rebound(&second),
        playlist_content(&second, "Runs", resolved()).unwrap()
    );
}

#[test]
fn shared_names_are_numbered_around_the_suffixes_already_there() {
    let names = numbered(["a", "a", "a (2)", "b", "a", "A"]);
    assert_eq!(names, ["a", "a (3)", "a (2)", "b", "a (4)", "A"]);

    // Linear in the number of names: this would take half a minute if every duplicate searched from 2.
    let many = numbered(vec!["run"; 20_000]);
    assert_eq!(many[19_999], "run (20000)");
    assert_eq!(many.iter().collect::<HashSet<_>>().len(), 20_000);
}

#[test]
fn entry_identity_survives_renaming_and_inserting_duplicate_labels_but_never_moves_to_a_neighbour()
{
    let item = ItemId::generate();
    let resolve = |name: &str, keys: &[&str]| {
        let mut group = playlist("a/b", keys);
        group.name = name.into();
        for entry in &mut group.entries {
            entry.name = "Gate".into();
        }
        let resolved = ResolvedPlaylists {
            playlists: vec![playlist("a", &["b/c"]), playlist("a%2Fb", &["c"]), group],
            warnings: Vec::new(),
        };
        Content::Playlist(playlist_content(&item, "runs", resolved).unwrap())
    };
    let before = resolve("a", &["x", "c"]);
    let marked = &before.entries()[3];
    assert_eq!(marked.label, "Gate (2)");
    let after = resolve("renamed", &["new", "x", "c"]);
    let found = after.entry(&marked.id).unwrap();
    assert_eq!(found.label, "Gate (3)");
    assert_eq!(found.video, marked.video);
    let Content::Playlist(after) = after else {
        panic!("expected playlist")
    };
    assert_eq!(after.entry_label(4), "renamed/Gate (3)");
    assert!(resolve("a", &["new", "x"]).entry(&marked.id).is_none());
}

#[test]
fn playlists_refuse_empty_groups_ambiguous_keys_and_duplicate_lanes() {
    let reason = |playlists| build(playlists).unwrap_err().reason;
    assert_eq!(
        reason(vec![playlist("run", &["a"]), playlist("empty", &[])]),
        "Playlists require at least one entry."
    );
    assert!(reason(vec![playlist("p", &["a"]), playlist("p", &["b"])]).contains("playlist key"));
    assert!(reason(vec![playlist("p", &["a", "a"])]).contains("entry key"));
    assert!(reason(vec![playlist("p", &[" "])]).contains("entry key"));
    let mut lanes = playlist("run", &["a"]);
    let overlay = handler_api::OverlayRef {
        label: "GT".into(),
        slot: "gt".into(),
        source: handler_api::LaneSource::File("/o.txt".into()),
        handler: "MOT_FILE".into(),
        options: Default::default(),
        metadata: Default::default(),
    };
    for (label, slot) in [("GT", "other"), ("Other", "gt")] {
        let other = OverlayRef {
            label: label.into(),
            slot: slot.into(),
            ..overlay.clone()
        };
        lanes.entries[0].overlays = vec![overlay.clone(), other];
        assert_eq!(
            build(vec![lanes.clone()]).unwrap_err().code,
            ErrorCode::OverlayInvalid
        );
    }
}
