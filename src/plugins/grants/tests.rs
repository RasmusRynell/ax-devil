use super::*;

#[test]
fn unreadable_grants_neither_authorize_old_tokens_nor_get_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plugin-grants.json");
    let data = dir.path().join("image");
    fs::write(&data, b"picture").unwrap();
    let store = GrantStore::new(Some(file.clone()));
    let original =
        r#"{"version":1,"grants":[{"id":"issued","plugin":"view","kind":"file","path":PATH}]}"#
            .replace(
                "PATH",
                &serde_json::to_string(&data.canonicalize().unwrap()).unwrap(),
            );
    for unreadable in [
        "{",
        r#"{"version":1,"grants":[{}]}"#,
        r#"{"version":2,"grants":[],"new_field":true}"#,
    ] {
        fs::write(&file, &original).unwrap();
        assert_eq!(
            store
                .read("view", "issued", None, None, None)
                .unwrap()
                .bytes,
            b"picture"
        );
        fs::write(&file, unreadable).unwrap();
        assert!(store.read("view", "issued", None, None, None).is_err());
        assert!(store.create("view", &data, GrantKind::File).is_err());
        store.retain_plugins(&[]);
        assert_eq!(fs::read_to_string(&file).unwrap(), unreadable);
    }
    fs::write(&file, original).unwrap();
    assert_eq!(
        store.create("view", &data, GrantKind::File).unwrap().grant,
        "issued"
    );
}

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

#[test]
fn removing_other_plugin_preserves_grants_of_temporarily_failed_plugin() {
    let dir = tempfile::tempdir().unwrap();
    let registry = dir.path().join("plugins.json");
    let make_plugin = |name: &str| {
        let folder = dir.path().join(name);
        fs::create_dir(&folder).unwrap();
        let manifest = serde_json::json!({
            "manifest": 2,
            "id": name,
            "name": name,
            "version": "1.0.0",
            "protocol": 3,
            "program": ["true"],
            "handlers": [{
                "kind": "playlist_resolver",
                "id": name,
                "name": name,
                "description": "test",
                "settings": []
            }]
        })
        .to_string();
        fs::write(folder.join("ax-devil-plugin.json"), &manifest).unwrap();
        (folder, manifest)
    };
    let (folder_a, manifest_a) = make_plugin("plugin-a");
    let (folder_b, _) = make_plugin("plugin-b");

    let data = dir.path().join("data.bin");
    fs::write(&data, b"hello").unwrap();

    let plugins = crate::plugins::Plugins::new(Ok(registry), handlers::Handlers::built_in());
    plugins.install(&folder_a).unwrap();
    plugins.install(&folder_b).unwrap();

    let grant_a = plugins
        .create_grant("plugin-a", &data, GrantKind::File)
        .unwrap();
    let grant_b = plugins
        .create_grant("plugin-b", &data, GrantKind::File)
        .unwrap();

    // Break plugin-a temporarily, then remove unrelated plugin-b.
    fs::write(folder_a.join("ax-devil-plugin.json"), "{broken").unwrap();
    plugins.remove("plugin-b").unwrap();

    // Repair plugin-a and reload: its grant must survive, while plugin-b's must be revoked.
    fs::write(folder_a.join("ax-devil-plugin.json"), manifest_a).unwrap();
    plugins.reread("plugin-a").unwrap();

    let read_a = plugins
        .read_grant("plugin-a", &grant_a.grant, None, None, None)
        .unwrap();
    assert_eq!(read_a.bytes, b"hello");

    let reloaded = GrantStore::new(Some(dir.path().join("plugin-grants.json")));
    assert!(matches!(
        reloaded.read("plugin-b", &grant_b.grant, None, None, None),
        Err(GrantError::NotFound(_))
    ));
}

#[test]
fn resolve_checks_plugin_ownership_and_kind() {
    let dir = tempfile::tempdir().unwrap();
    let store = GrantStore::new(None);
    let info = store.create("p", dir.path(), GrantKind::Folder).unwrap();
    assert_eq!(
        store.resolve("p", &info.grant, GrantKind::Folder).unwrap(),
        fs::canonicalize(dir.path()).unwrap()
    );
    assert!(matches!(
        store.resolve("other", &info.grant, GrantKind::Folder),
        Err(GrantError::NotFound(_))
    ));
    assert!(matches!(
        store.resolve("p", &info.grant, GrantKind::File),
        Err(GrantError::Invalid(_))
    ));
}

#[test]
fn list_for_plugin_orders_recent_first_isolates_and_skips_missing() {
    let dir = tempfile::tempdir().unwrap();
    let folder_a = dir.path().join("a");
    let folder_b = dir.path().join("b");
    let file_c = dir.path().join("c.json");
    fs::create_dir(&folder_a).unwrap();
    fs::create_dir(&folder_b).unwrap();
    fs::write(&file_c, "{}").unwrap();

    let store = GrantStore::new(None);
    let a = store.create("p1", &folder_a, GrantKind::Folder).unwrap();
    let b = store.create("p1", &folder_b, GrantKind::Folder).unwrap();
    let c = store.create("p1", &file_c, GrantKind::File).unwrap();
    let _other = store.create("p2", &folder_a, GrantKind::Folder).unwrap();

    // Re-creating `a` promotes it to most-recently-used.
    store.create("p1", &folder_a, GrantKind::Folder).unwrap();
    // Deleting `c` hides it from the listing.
    fs::remove_file(&file_c).unwrap();
    let _ = c;

    let listed = store.list_for_plugin("p1");
    let ids: Vec<_> = listed.iter().map(|g| g.grant.as_str()).collect();
    assert_eq!(ids, [a.grant.as_str(), b.grant.as_str()]);
    assert_eq!(store.list_for_plugin("p2").len(), 1);
}

#[test]
fn file_grants_do_not_evict_folder_grants_and_listing_bumps_recency() {
    let dir = tempfile::tempdir().unwrap();
    let grants_file = dir.path().join("plugin-grants.json");
    let store = GrantStore::new(Some(grants_file.clone()));

    let folder_a = dir.path().join("folder_a");
    let folder_b = dir.path().join("folder_b");
    fs::create_dir(&folder_a).unwrap();
    fs::create_dir(&folder_b).unwrap();
    let ga = store.create("p", &folder_a, GrantKind::Folder).unwrap();
    let gb = store.create("p", &folder_b, GrantKind::Folder).unwrap();

    // Creating more than MOST_GRANTS_PER_PLUGIN file grants must not evict folder grants.
    for i in 0..=MOST_GRANTS_PER_PLUGIN {
        let file = dir.path().join(format!("photo_{i}.jpg"));
        fs::write(&file, [i as u8]).unwrap();
        store.create("p", &file, GrantKind::File).unwrap();
    }
    assert!(store.list("p", &ga.grant, None, false).is_ok());

    // Listing `ga` promotes it ahead of `gb` and persists that order.
    let reloaded = GrantStore::new(Some(grants_file));
    let folder_ids: Vec<_> = reloaded
        .list_for_plugin("p")
        .into_iter()
        .filter(|g| g.kind == GrantKind::Folder)
        .map(|g| g.grant)
        .collect();
    assert_eq!(folder_ids, [ga.grant, gb.grant]);
}
