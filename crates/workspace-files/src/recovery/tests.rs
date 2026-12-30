use super::*;
use std::io::Write;

#[test]
fn a_failed_first_write_removes_the_reservation_but_a_failed_update_keeps_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let folder = RecoveryFolder::new(dir.path().to_owned());
    for previously_written in [false, true] {
        let copy = folder.reserve("Untitled").unwrap();
        let path = copy.path().to_owned();
        assert!(path.is_file(), "reservation succeeds before the disk fills");
        if previously_written {
            copy.write(&Workspace::default(), None).unwrap();
        }
        let before = fs::read(&path).unwrap();
        let error = copy
            .write_with(|temp| {
                temp.write_all(b"partial document")?;
                Err(io::ErrorKind::StorageFull.into())
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::SaveFailed);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(
            fs::read_dir(dir.path()).unwrap().count(),
            2,
            "only the copy and its lock"
        );
        assert_eq!(
            copy.is_written(),
            previously_written,
            "only a written copy may be published in Recents"
        );
        // A forked child can still have this descriptor open when the next window claims the copy.
        #[cfg(unix)]
        let _inherited = copy.lock.try_clone().unwrap();
        drop(copy);
        if previously_written {
            let recovered = folder.claim(&path).unwrap();
            assert_eq!(recovered.read().unwrap().0, Workspace::default());
            recovered.delete().unwrap();
        } else {
            assert!(!path.exists());
            assert!(!lock_path(&path).exists());
            let retry = folder.reserve("Untitled").unwrap();
            retry.delete().unwrap();
            let reused = folder.reserve("Untitled").unwrap();
            drop(retry);
            assert!(
                reused.path().is_file(),
                "dropping a deleted reservation cannot remove a reused name"
            );
            let retry = reused;
            assert_eq!(
                retry.path(),
                path,
                "the failed reservation released its name and lock"
            );
        }
    }
}
