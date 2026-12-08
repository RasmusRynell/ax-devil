use super::*;

#[test]
fn grants_persist_deduplicate_and_isolate_across_plugins() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("scan");
    fs::create_dir_all(data.join("sub")).unwrap();
    fs::write(data.join("meta.json"), r#"{"ok":true}"#).unwrap();
    fs::write(data.join("sub/points.bin"), [1u8, 2, 3, 4, 5, 6]).unwrap();
    fs::write(data.join(".hidden"), "secret").unwrap();

    let grants_file = dir.path().join("plugin-grants.json");
    let store = GrantStore::new(Some(grants_file.clone()));
    let first = store
        .create("room-viewer", &data, GrantKind::Folder)
        .unwrap();
    assert_eq!(first.name, "scan");
    assert_eq!(first.kind, GrantKind::Folder);

    // Same (plugin, path, kind) reuses the grant id.
    let again = store
        .create("room-viewer", &data, GrantKind::Folder)
        .unwrap();
    assert_eq!(again.grant, first.grant);

    // Reloading from disk keeps the grant.
    let reloaded = GrantStore::new(Some(grants_file));
    let listed = reloaded
        .list("room-viewer", &first.grant, None, true)
        .unwrap();
    assert!(!listed.truncated);
    let paths: Vec<_> = listed.entries.iter().map(|e| e.path.as_str()).collect();
    assert_eq!(paths, ["sub", "meta.json", "sub/points.bin"]);

    // Another plugin cannot use this grant.
    assert!(matches!(
        reloaded.list("other-plugin", &first.grant, None, false),
        Err(GrantError::NotFound(_))
    ));

    // Range read returns exact slice and full size.
    let slice = reloaded
        .read(
            "room-viewer",
            &first.grant,
            Some("sub/points.bin"),
            Some(2),
            Some(3),
        )
        .unwrap();
    assert_eq!(slice.bytes, vec![3, 4, 5]);
    assert_eq!(slice.total_size, 6);

    // Revoking removes all grants for that plugin.
    reloaded.retain_plugins(&[]);
    assert!(matches!(
        reloaded.list("room-viewer", &first.grant, None, false),
        Err(GrantError::NotFound(_))
    ));
}

#[cfg(unix)]
#[test]
fn traversal_and_escaping_symlinks_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let granted = dir.path().join("granted");
    fs::create_dir(&granted).unwrap();
    let secret = dir.path().join("secret.txt");
    fs::write(&secret, "top-secret").unwrap();
    fs::write(granted.join("inside.txt"), "ok").unwrap();
    std::os::unix::fs::symlink(&secret, granted.join("escape.txt")).unwrap();

    let store = GrantStore::new(None);
    let info = store.create("p", &granted, GrantKind::Folder).unwrap();

    // Listing skips escaping symlinks.
    let listed = store.list("p", &info.grant, None, true).unwrap();
    assert_eq!(listed.entries.len(), 1);
    assert_eq!(listed.entries[0].path, "inside.txt");

    // Direct reads via .. or symlink are refused.
    for bad in ["../secret.txt", "/etc/passwd", "escape.txt"] {
        assert!(
            matches!(
                store.read("p", &info.grant, Some(bad), None, None),
                Err(GrantError::Invalid(_))
            ),
            "{bad}"
        );
    }
}

#[test]
fn file_grant_reads_only_the_granted_file_and_rejects_listing() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("mesh.glb");
    fs::write(&file, b"glTF1234").unwrap();

    let store = GrantStore::new(None);
    let info = store.create("p", &file, GrantKind::File).unwrap();
    assert_eq!(info.name, "mesh.glb");
    assert!(matches!(
        store.list("p", &info.grant, None, false),
        Err(GrantError::Invalid(_))
    ));
    assert!(matches!(
        store.read("p", &info.grant, Some("other"), None, None),
        Err(GrantError::Invalid(_))
    ));
    let data = store.read("p", &info.grant, None, None, None).unwrap();
    assert_eq!(data.bytes, b"glTF1234");
    assert_eq!(data.total_size, 8);
}

#[cfg(unix)]
#[test]
fn root_replaced_with_symlink_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let granted = dir.path().join("granted");
    fs::create_dir(&granted).unwrap();
    fs::write(dir.path().join("sibling.txt"), "secret").unwrap();

    let store = GrantStore::new(None);
    let info = store.create("p", &granted, GrantKind::Folder).unwrap();

    fs::remove_dir(&granted).unwrap();
    std::os::unix::fs::symlink(dir.path(), &granted).unwrap();

    assert!(matches!(
        store.list("p", &info.grant, None, false),
        Err(GrantError::Invalid(_))
    ));
    assert!(matches!(
        store.read("p", &info.grant, Some("sibling.txt"), None, None),
        Err(GrantError::Invalid(_))
    ));
}

#[test]
fn depth_limit_skips_only_deep_subtree_not_shallow_siblings() {
    let dir = tempfile::tempdir().unwrap();
    let mut deep = dir.path().join("a_deep");
    for level in 0..=fs_ops::MOST_LIST_DEPTH + 1 {
        deep = deep.join(format!("d{level}"));
    }
    fs::create_dir_all(&deep).unwrap();
    fs::write(deep.join("too_deep.txt"), "x").unwrap();

    let sibling = dir.path().join("z_shallow");
    fs::create_dir(&sibling).unwrap();
    fs::write(sibling.join("keep.txt"), "ok").unwrap();

    let store = GrantStore::new(None);
    let info = store.create("p", dir.path(), GrantKind::Folder).unwrap();
    let listed = store.list("p", &info.grant, None, true).unwrap();
    assert!(listed.truncated);
    assert!(
        listed
            .entries
            .iter()
            .any(|e| e.path == "z_shallow/keep.txt")
    );
    assert!(!listed.entries.iter().any(|e| e.name == "too_deep.txt"));
}

#[test]
fn reconcile_picks_up_external_revocation_and_create_does_not_resurrect_it() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plugin-grants.json");
    let data = dir.path().join("a.bin");
    let other = dir.path().join("b.bin");
    fs::write(&data, b"1").unwrap();
    fs::write(&other, b"2").unwrap();

    let server = GrantStore::new(Some(file.clone()));
    let g1 = server.create("p", &data, GrantKind::File).unwrap();

    // Simulate an external `ax-devil plugins remove p` revoking grants on disk.
    let cli = GrantStore::new(Some(file.clone()));
    cli.retain_plugins(&[]);

    // Creating a grant for another plugin must not resurrect `g1` on disk.
    let _g2 = server.create("q", &other, GrantKind::File).unwrap();
    assert!(matches!(
        server.read("p", &g1.grant, None, None, None),
        Err(GrantError::NotFound(_))
    ));

    // Reconcile drops removed plugins and preserves remaining ones.
    server.reconcile(Some(&["q".to_owned()]));
    let reloaded = GrantStore::new(Some(file));
    assert!(matches!(
        reloaded.read("p", &g1.grant, None, None, None),
        Err(GrantError::NotFound(_))
    ));
}
