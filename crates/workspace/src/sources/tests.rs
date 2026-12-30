use super::*;
use crate::{
    Environment, PlaylistRecipe,
    intake::{NewOverlay, playlist, video},
};
use foundation::{ErrorCode, Interrupt, ItemId, UserError};
use handler_api::{
    Field, FieldKind, PlaylistResolver, ResolvedPlaylists, ResolverSpec, Settings, Values,
};
use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};

fn write_at(path: &Path, text: &str, seconds: u64) {
    fs::write(path, text).unwrap();
    let file = fs::File::options().write(true).open(path).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))
        .unwrap();
}

#[test]
fn a_playlist_notices_an_overlay_added_below_its_resolver_folder() {
    let folder = tempfile::tempdir().unwrap();
    let gt = folder.path().join("SEQ-01/gt");
    fs::create_dir_all(&gt).unwrap();
    fs::write(
        folder.path().join("SEQ-01/seqinfo.ini"),
        "[Sequence]\nframeRate=25\nseqLength=10\nimWidth=64\nimHeight=48\n",
    )
    .unwrap();
    age(&gt);
    let settings = Settings::from_iter([("root".into(), folder.path().to_str().unwrap().into())]);
    let handlers = Handlers::built_in();
    let item = playlist("mot_challenge", settings, &handlers).unwrap();
    let token = CancelToken::new();
    let (resolved, watch) = Watch::read(&item.recipe, &handlers, &token, || {
        item.resolve(&handlers, &Environment::literal(), &token)
    });
    assert!(resolved.unwrap().entries()[0].overlays.is_empty());
    let watch = watch.unwrap();
    assert!(watch.changes(&watch.look(&token).unwrap()).is_empty());

    fs::write(gt.join("gt.txt"), "1,1,0,0,1,1,1,-1,-1,-1\n").unwrap();
    assert_eq!(
        watch.changes(&watch.look(&token).unwrap()),
        BTreeSet::from([gt])
    );
}

#[test]
fn a_video_watches_an_overlay_from_before_the_read_through_rewrites_and_removal() {
    let folder = tempfile::tempdir().unwrap();
    let (video_file, overlay_file) = (folder.path().join("a.mp4"), folder.path().join("gt.txt"));
    let overlay = NewOverlay {
        slot: None,
        path: overlay_file.clone(),
        handler: None,
        label: None,
        options: Settings::from_iter([("width".into(), 64.into()), ("height".into(), 48.into())]),
    };
    let handlers = Handlers::built_in();
    let item = video(&video_file, &[overlay], &handlers).unwrap();
    let token = CancelToken::new();

    // Both files appear while resolving. Only the missing overlay should trigger another attempt.
    let (result, watch) = Watch::read(&item.recipe, &handlers, &token, || {
        fs::write(&video_file, "video").unwrap();
        let result = item.resolve(&handlers, &Environment::literal(), &token);
        write_at(&overlay_file, "one", 1_000);
        result
    });
    assert!(result.is_err());
    let mut watch = watch.unwrap();
    let mut changed = || {
        let now = watch.look(&token).unwrap();
        assert_eq!(watch.changes(&now), BTreeSet::from([overlay_file.clone()]));
        watch.accept(now);
    };
    changed();
    write_at(&overlay_file, "two", 2_000);
    changed();
    fs::remove_file(&overlay_file).unwrap();
    changed();

    let bare = video(&video_file, &[], &handlers).unwrap();
    let (resolved, nothing) = Watch::read(&bare.recipe, &handlers, &token, || {
        bare.resolve(&handlers, &Environment::literal(), &token)
    });
    resolved.unwrap();
    let nothing = nothing.unwrap();
    write_at(&overlay_file, "back", 3_000);
    assert!(nothing.changes(&nothing.look(&token).unwrap()).is_empty());
}

#[test]
fn a_failed_read_still_watches_resolver_files_and_defaults_added_since_the_recipe_was_saved() {
    struct Watching(PathBuf, ResolverSpec);
    impl PlaylistResolver for Watching {
        fn spec(&self) -> &ResolverSpec {
            &self.1
        }
        fn watched(
            &self,
            _: &Values,
            _: &CancelToken,
        ) -> Result<Vec<PathBuf>, Interrupt<UserError>> {
            Ok(vec![self.0.clone()])
        }
        fn resolve(
            &self,
            settings: &Values,
            _: &CancelToken,
        ) -> Result<ResolvedPlaylists, Interrupt<UserError>> {
            // Both inputs are corrected while the failed read of the original files is still in flight.
            write_at(&self.0, "fixed!", 2_000);
            write_at(settings.path("index").unwrap(), "{}", 2_000);
            Err(Interrupt::Failed(UserError::new(
                ErrorCode::PlaylistInvalid,
                "Malformed descriptor",
            )))
        }
    }
    let (root, folder) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let descriptor = folder.path().join("seqinfo.ini");
    let index = folder.path().join("index.json");
    write_at(&descriptor, "malformed", 1_000);
    write_at(&index, "[]", 1_000);
    let mut spec = ResolverSpec {
        id: "watching".into(),
        ..Handlers::built_in()
            .resolver("mot_challenge")
            .unwrap()
            .spec()
            .clone()
    };
    spec.form.fields.push(Field {
        default: Some(serde_json::json!(index)),
        ..Field::new("index", "Index", FieldKind::File { extensions: vec![] })
    });
    let handlers = Handlers::built_in().with_resolvers([
        Arc::new(Watching(descriptor.clone(), spec)) as Arc<dyn PlaylistResolver>,
    ]);
    let settings = Settings::from_iter([("root".into(), root.path().to_str().unwrap().into())]);
    let recipe = Recipe::new(Source::Playlist(PlaylistRecipe {
        resolver: "watching".into(),
        settings,
    }));
    let token = CancelToken::new();

    let (result, watch) = Watch::read(&recipe, &handlers, &token, || {
        recipe.resolve(
            &ItemId::generate(),
            "",
            &handlers,
            &Environment::literal(),
            &token,
        )
    });
    assert!(
        matches!(result, Err(Interrupt::Failed(error)) if error.code == ErrorCode::PlaylistInvalid)
    );
    let watch = watch.unwrap();
    assert_eq!(
        watch.changes(&watch.look(&token).unwrap()),
        BTreeSet::from([descriptor, index])
    );
}

/// Sets the modification time of `folder` far in the past, so a later entry added to it shows as a change however
/// coarse the clock of the file system is.
fn age(folder: &Path) {
    let mut options = fs::File::options();
    // Windows opens a folder only with backup semantics, and sets its times only from a handle that can write.
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(options.write(true), 0x0200_0000);
    #[cfg(not(windows))]
    options.read(true);
    let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000);
    options.open(folder).unwrap().set_modified(old).unwrap();
}

#[cfg(unix)]
#[test]
fn a_symbolic_link_to_a_folder_outside_is_not_followed_but_a_real_subfolder_is() {
    let (watched, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let real = watched.path().join("real");
    fs::create_dir(&real).unwrap();
    std::os::unix::fs::symlink(outside.path(), watched.path().join("link")).unwrap();
    for folder in [watched.path(), real.as_path(), outside.path()] {
        age(folder);
    }
    let paths = SourcePaths {
        files: BTreeSet::new(),
        folders: BTreeSet::from([watched.path().to_owned()]),
    };
    let token = CancelToken::new();
    let before = paths.snapshot(&token).unwrap();

    fs::write(outside.path().join("elsewhere.txt"), "x").unwrap();
    assert!(before.changes(&paths.snapshot(&token).unwrap()).is_empty());

    fs::write(real.join("here.txt"), "x").unwrap();
    assert_eq!(
        before.changes(&paths.snapshot(&token).unwrap()),
        BTreeSet::from([real])
    );
}

#[test]
fn a_tree_past_the_folder_limit_still_gives_a_snapshot_of_the_folders_before_the_limit() {
    let root = tempfile::tempdir().unwrap();
    let [first, limit, past] = ["a", "b", "c"].map(|name| root.path().join(name));
    // Folders are walked in order: `first` and its subfolders, then `limit`, which is the last one the budget covers,
    // then `past`, which is one beyond it.
    fs::create_dir_all(&limit).unwrap();
    fs::create_dir_all(&past).unwrap();
    for number in 0..MAX_FOLDERS - 2 {
        fs::create_dir_all(first.join(format!("sub{number}"))).unwrap();
    }
    for folder in [&first, &limit, &past] {
        age(folder);
    }
    let paths = SourcePaths {
        files: BTreeSet::new(),
        folders: BTreeSet::from([first.clone(), limit.clone(), past.clone()]),
    };
    let token = CancelToken::new();
    let before = paths.snapshot(&token).unwrap();
    assert!(before.truncated);

    fs::write(past.join("late.txt"), "x").unwrap();
    assert!(before.changes(&paths.snapshot(&token).unwrap()).is_empty());

    fs::write(first.join("early.txt"), "x").unwrap();
    fs::write(limit.join("last.txt"), "x").unwrap();
    assert_eq!(
        before.changes(&paths.snapshot(&token).unwrap()),
        BTreeSet::from([first, limit])
    );
}
