use super::*;

#[test]
fn an_edit_keeps_the_item_and_resolves_again_only_when_the_recipe_changed() {
    let folder = tempfile::tempdir().unwrap();
    let (first, second) = (folder.path().join("a.mp4"), folder.path().join("b.mp4"));
    std::fs::write(&first, "x").unwrap();
    std::fs::write(&second, "x").unwrap();
    let (kept, edited) = (item(&first), item(&first));
    let (kept_id, edited_id) = (kept.id, edited.id);
    let (state, jobs) = add(
        &WorkspaceState::default(),
        vec![kept, edited.clone()],
        false,
    );
    let mut state = jobs.iter().fold(state, |state, job| finish(&state, job));
    state.open.insert(edited_id);
    let before = generation(&state, edited_id);
    let hide = DocCommand::SetHidden {
        target: HiddenRef::Lane(content_id(&state, edited_id), "lane".into()),
        hidden: true,
    };
    let (state, _) = apply(&state, hide);
    let mark = BookmarkCommand::Add {
        id: foundation::BookmarkId::generate(),
        item: edited_id,
        entry: crate::ContentId::of_item(&edited_id),
        frame: 3,
        time: foundation::MediaTime::from_us(120_000),
    };
    let review = BookmarkCommand::SetReviewed {
        target: crate::BookmarkTarget {
            item: edited_id,
            entry: None,
        },
        reviewed: true,
    };
    let (state, _) = apply(&state, DocCommand::Bookmarks(mark));
    let (state, _) = apply(&state, DocCommand::Bookmarks(review));
    assert_eq!(state.workspace.bookmarks.len(), 1);
    assert_eq!(state.workspace.reviewed.len(), 1);
    let edit = |state: &WorkspaceState, changed: WorkspaceItem| {
        apply(
            state,
            DocCommand::EditItem {
                item: Box::new(changed),
                content: None,
            },
        )
    };

    let (same, jobs) = edit(&state, edited.clone());
    assert!(
        (same == state) && jobs.is_empty(),
        "an equal edit does nothing"
    );

    let renamed = WorkspaceItem {
        label: "Gate".into(),
        ..edited.clone()
    };
    let (named, jobs) = edit(&state, renamed.clone());
    assert!(jobs.is_empty(), "a new name resolves nothing");
    assert_eq!(named.workspace.items[1].label, "Gate");
    assert_eq!(generation(&named, edited_id), before);
    assert_eq!(
        named.hidden, state.hidden,
        "a new name keeps what was hidden"
    );

    let (again, jobs) = apply(
        &state,
        DocCommand::RenameItem {
            item: edited_id,
            label: " Gate ".into(),
        },
    );
    assert!(
        jobs.is_empty() && again == named,
        "renaming is an edit of the name alone"
    );

    let moved = WorkspaceItem {
        recipe: item(&second).recipe,
        ..renamed
    };
    let (moved_state, jobs) = edit(&named, moved.clone());
    assert_eq!(jobs.len(), 1, "a new recipe resolves again");
    assert!(moved_state.hidden.is_empty() && moved_state.open.contains(&edited_id));
    let ids: Vec<_> = moved_state
        .workspace
        .items
        .iter()
        .map(|item| item.id)
        .collect();
    assert_eq!(ids, [kept_id, edited_id], "the item keeps its place");
    let moved_state = finish(&moved_state, &jobs[0]);
    assert!(generation(&moved_state, edited_id) > before);
    assert_eq!(
        (
            &moved_state.workspace.bookmarks,
            &moved_state.workspace.reviewed
        ),
        (&state.workspace.bookmarks, &state.workspace.reviewed),
        "a new recipe keeps the marks and the review state"
    );

    let playlist = WorkspaceItem {
        recipe: crate::Recipe::new(Source::Playlist(crate::PlaylistRecipe {
            resolver: "mot_challenge".into(),
            settings: Default::default(),
        })),
        ..moved
    };
    let (other_kind, jobs) = edit(&moved_state, playlist);
    assert!(
        (other_kind == moved_state) && jobs.is_empty(),
        "an item keeps its kind"
    );
}

#[test]
fn a_staged_playlist_edit_keeps_derived_lanes_and_clears_old_changes() {
    let folder = tempfile::tempdir().unwrap();
    let gt = folder.path().join("a/gt/gt.txt");
    for sequence in ["a", "b"] {
        let dir = folder.path().join(sequence);
        std::fs::create_dir_all(dir.join("gt")).unwrap();
        std::fs::write(
            dir.join("seqinfo.ini"),
            "[Sequence]\nframeRate=25\nseqLength=10\nimWidth=64\nimHeight=48\n",
        )
        .unwrap();
    }
    std::fs::write(&gt, "1,1,0,0,1,1,1,-1,-1,-1\n").unwrap();
    let handlers = Handlers::built_in();
    let playlist = |names: &[&str]| {
        let settings = handler_api::Settings::from_iter([
            ("root".into(), serde_json::json!(folder.path())),
            ("sequences".into(), serde_json::json!(names)),
        ]);
        crate::intake::playlist("mot_challenge", settings, &handlers).unwrap()
    };
    let derive = |slot: &str, input: &str| crate::DerivedLane {
        slot: slot.into(),
        label: slot.into(),
        handler: "acme".into(),
        options: Default::default(),
        lanes: [("in".to_owned(), input.to_owned())].into(),
        video: true,
    };
    let mut original = playlist(&["a"]);
    original.recipe.derived = vec![derive("iou", "GT"), derive("chain", "iou")];
    let id = original.id;
    let (state, jobs) = add(&WorkspaceState::default(), vec![original], true);
    let state = finish(&state, &jobs[0]);
    let (state, _) = apply(&state, DocCommand::SourceChanged(id, vec![], true));
    assert!(state.changed.contains_key(&id));

    // The dialog resolved the new selection before the store knew which item's lanes to keep.
    let mut edited = playlist(&["a", "b"]);
    edited.id = id;
    let staged = edited
        .resolve(&handlers, &Environment::literal(), &CancelToken::new())
        .unwrap();
    let (state, jobs) = apply(
        &state,
        DocCommand::EditItem {
            item: Box::new(edited),
            content: Some(Box::new(staged)),
        },
    );
    assert!(jobs.is_empty(), "the resolver has already run");
    let Resolution::Resolved { content, .. } = &state.resolutions[&id] else {
        panic!("the edited playlist is ready");
    };
    let [a, b] = content.entries() else {
        panic!("both selected entries")
    };
    assert_eq!(a.lane_slots(), ["GT", "iou", "chain"]);
    assert!(b.overlays.is_empty(), "no GT input for the chain");
    let crate::LaneSource::Derived { lanes, video } = &a.overlays[2].source else {
        panic!("a derived lane");
    };
    assert_eq!(lanes[0].1.slot, "iou");
    assert_eq!(lanes[0].1.files(), [gt.as_path()]);
    assert_eq!(video.as_ref(), Some(&a.video));
    assert!(!state.changed.contains_key(&id));
    let reopened = state.workspace.items[0]
        .resolve(&handlers, &Environment::literal(), &CancelToken::new())
        .unwrap();
    assert_eq!(&reopened, content);
}

#[test]
fn a_derived_lane_resolves_the_item_again_and_a_forward_reference_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("a.mp4");
    std::fs::write(&file, "x").unwrap();
    let video = item(&file);
    let id = video.id;
    let (state, jobs) = add(&WorkspaceState::default(), vec![video], false);
    let state = finish(&state, &jobs[0]);
    let lane = |input: &str| crate::DerivedLane {
        slot: String::new(),
        label: "IoU".into(),
        handler: "acme_iou".into(),
        options: Default::default(),
        lanes: [("in".to_owned(), input.to_owned())].into(),
        video: false,
    };
    let set = |state: &WorkspaceState, slot: &str, lane| {
        apply(
            state,
            DocCommand::SetDerivedLane {
                item: id,
                slot: slot.into(),
                lane,
            },
        )
    };

    let (state, jobs) = set(&state, "a", Some(lane("gt")));
    assert_eq!(jobs.len(), 1, "the item resolves again");
    let (state, _) = set(&state, "b", Some(lane("a")));
    let derived = &state.workspace.items[0].recipe.derived;
    assert_eq!(
        derived.iter().map(|d| d.slot.as_str()).collect::<Vec<_>>(),
        ["a", "b"]
    );

    for forward in ["b", "a"] {
        let (refused, jobs) = set(&state, "a", Some(lane(forward)));
        assert!(
            refused == state && jobs.is_empty(),
            "'a' may not read '{forward}'"
        );
    }
    let (removed, _) = set(&state, "a", None);
    assert_eq!(removed.workspace.items[0].recipe.derived.len(), 1);
}
