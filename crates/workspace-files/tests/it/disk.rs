//! The permissions of new and replaced workspace files on Unix.

#![cfg(unix)]

use std::{fs, os::unix::fs::PermissionsExt};
use workspace::Workspace;
use workspace_files::{SUFFIX, load, save};

fn mode(path: &std::path::Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn a_new_file_is_private_and_an_existing_file_keeps_its_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let new = dir.path().join(format!("new{SUFFIX}"));
    save(&Workspace::default(), &new).unwrap();
    assert_eq!(mode(&new), 0o600);

    let old = dir.path().join(format!("old{SUFFIX}"));
    fs::write(&old, "").unwrap();
    fs::set_permissions(&old, fs::Permissions::from_mode(0o644)).unwrap();
    save(&Workspace::default(), &old).unwrap();
    assert_eq!(mode(&old), 0o644);
    load(&old).unwrap();
}
