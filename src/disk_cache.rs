//! The files ax-devil keeps in the cache folder (frame indexes, overlays, derived inputs and thumbnails), found and
//! removed for `clear-cache`. The command's `main` and `all` scopes remove the same files; they differ in how the
//! command lists them (see `src/cli/clear_cache.rs`).
//!
//! Each writer recognizes its own filenames, since the cache can share a folder with unrelated files. Only regular
//! files directly inside plain subfolders count. Removal checks both again immediately before unlinking. A swap
//! during that instant is still possible because std cannot unlink relative to an open directory.

use crate::thumbnails;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

type Recognize = fn(&str) -> bool;

/// Each kind's subfolder and filename rule.
const KINDS: [(&str, Recognize); 5] = [
    (media::INDEX_FOLDER, media::is_index_file),
    (scene_store::SCENE_FOLDER, scene_store::is_scene_file),
    (scene_store::LANE_FOLDER, scene_store::is_lane_file),
    (scene_store::DERIVED_FOLDER, scene_store::is_bundle_file),
    (thumbnails::FOLDER, thumbnails::is_thumbnail),
];

/// The cache files of one kind.
#[derive(Debug)]
pub struct Location {
    /// The folder they are in.
    pub folder: PathBuf,
    files: Vec<(PathBuf, u64)>,
}

impl Location {
    /// How many files there are.
    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    /// Their size together, in bytes.
    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|(_, bytes)| bytes).sum()
    }
}

/// What [`clear`] removed and what it could not.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Cleared {
    /// How many files were removed.
    pub files: usize,
    /// The size of the removed files, in bytes, as scanned.
    pub bytes: u64,
    /// One line for each file that could not be removed: its path and the reason.
    pub failures: Vec<String>,
}

impl Cleared {
    /// The sentence that says how much was removed, such as `Removed 3 files (1.2 MiB).`.
    pub fn summary(&self) -> String {
        format!("Removed {} ({}).", files(self.files), size(self.bytes))
    }
}

/// A file count with its noun: `1 file`, `3 files`.
pub fn files(count: usize) -> String {
    format!("{count} {}", if count == 1 { "file" } else { "files" })
}

/// A size in binary units: `512 B`, `1.5 KiB`, `3.0 MiB`.
pub fn size(bytes: u64) -> String {
    let mut value = bytes as f64;
    let mut unit = "B";
    for next in ["KiB", "MiB", "GiB", "TiB"] {
        if value < 1024.0 {
            break;
        }
        value /= 1024.0;
        unit = next;
    }
    if unit == "B" {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {unit}")
    }
}

/// What [`scan`] found.
#[derive(Debug, Default)]
pub struct Scan {
    /// The locations whose folders exist, with or without cache files.
    pub locations: Vec<Location>,
    /// Cache subfolders that are not plain folders (a symbolic link, say) and were left alone.
    pub skipped: Vec<PathBuf>,
}

impl Scan {
    /// How many cache files there are in all the locations.
    pub fn file_count(&self) -> usize {
        self.locations.iter().map(Location::file_count).sum()
    }

    /// Their size together, in bytes.
    pub fn bytes(&self) -> u64 {
        self.locations.iter().map(Location::bytes).sum()
    }
}

/// The locations under `cache_dir` whose folders exist, empty ones included. A folder that does not exist is left out.
pub fn scan(cache_dir: &Path) -> Result<Scan, String> {
    let mut found = Scan::default();
    for (subfolder, recognize) in KINDS {
        let folder = cache_dir.join(subfolder);
        let mut files = Vec::new();
        match visit(&folder, recognize, |path, metadata| {
            files.push((path, metadata.len()))
        }) {
            Ok(true) => found.locations.push(Location { folder, files }),
            Ok(false) => found.skipped.push(folder),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("Cannot read {}: {error}", folder.display())),
        }
    }
    Ok(found)
}

fn plain_folder(folder: &Path) -> io::Result<bool> {
    Ok(fs::symlink_metadata(folder)?.is_dir())
}

/// Visits only completed cache files, returning false for a link or other non-directory.
/// A concurrent clear or prune can remove a listed entry.
pub(crate) fn visit(
    folder: &Path,
    recognize: Recognize,
    mut accept: impl FnMut(PathBuf, fs::Metadata),
) -> io::Result<bool> {
    if !plain_folder(folder)? {
        return Ok(false);
    }
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if !entry.file_name().to_str().is_some_and(recognize) {
            continue;
        }
        match entry.metadata() {
            Ok(metadata) if metadata.is_file() => accept(entry.path(), metadata),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

/// Checks the cache subfolder before touching its entry. Only a missing folder or file permits creation.
pub(crate) fn check_file(path: &Path) -> io::Result<()> {
    let folder = path.parent().ok_or(io::ErrorKind::NotADirectory)?;
    if !plain_folder(folder)? || !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::other("not a regular file in a plain folder"));
    }
    Ok(())
}

/// Removes a file previously found by [`visit`] unless a link has replaced it or its folder.
pub(crate) fn remove(path: &Path) -> io::Result<()> {
    check_file(path)?;
    fs::remove_file(path)
}

/// Removes the files of `locations`, counting the ones it removed. A file that is already gone is not counted and
/// not a failure; any other failure is listed and the rest are still removed.
pub fn clear(locations: &[Location]) -> Cleared {
    let mut cleared = Cleared::default();
    for location in locations {
        for (path, bytes) in &location.files {
            match remove(path) {
                Ok(()) => {
                    cleared.files += 1;
                    cleared.bytes += bytes;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => cleared
                    .failures
                    .push(format!("Cannot remove {}: {error}", path.display())),
            }
        }
    }
    cleared
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_removes_only_cache_files_and_counts_what_it_removed() {
        let cache = tempfile::tempdir().unwrap();
        let digest = "a0".repeat(32);
        let owned = [
            ("frame-index/gate-1.mp4-0123456789abcdef.axidx", 100),
            ("frame-index/b-fedcba9876543210.axidx", 28),
            (&format!("scenes/{digest}.axscene"), 1000),
            (&format!("lanes/{digest}.jsonl"), 7),
            (&format!("derived/{digest}.json"), 9),
            ("thumbnails/0123456789abcdef-560.jpg", 10),
        ];
        let unrelated = [
            "frame-index/notes.axidx",
            "frame-index/gate-0123456789abcdeg.axidx",
            "scenes/old.axscene",
            "lanes/annotations.jsonl",
            "derived/measurements.json",
            &format!("derived/{}.json", "x".repeat(64)),
            "thumbnails/holiday.jpg",
            "thumbnails/0123456789abcdef-123.jpg",
            "settings.json",
            &format!("scenes/nested/{digest}.axscene"),
        ];
        for (name, size) in owned.into_iter().chain(unrelated.map(|name| (name, 5))) {
            let path = cache.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, vec![7; size]).unwrap();
        }

        let found = scan(cache.path()).unwrap();
        let cleared = clear(&found.locations);
        for name in unrelated {
            assert_eq!(fs::read(cache.path().join(name)).unwrap(), [7; 5], "{name}");
        }
        for (name, _) in owned {
            assert!(!cache.path().join(name).exists(), "{name} was left behind");
        }
        assert_eq!((found.file_count(), found.bytes()), (6, 1154));
        assert_eq!((cleared.files, cleared.bytes), (6, 1154));
        assert!(cleared.failures.is_empty());
        assert_eq!(scan(cache.path()).unwrap().file_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_subfolder_that_is_a_link_is_skipped_and_what_it_points_to_survives() {
        let cache = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let external = outside.path().join(format!("{}.axscene", "a".repeat(64)));
        fs::write(&external, [0; 10]).unwrap();
        std::os::unix::fs::symlink(outside.path(), cache.path().join("scenes")).unwrap();

        let found = scan(cache.path()).unwrap();
        assert!(found.locations.is_empty());
        assert_eq!(found.skipped, [cache.path().join("scenes")]);

        // Swapped for a link after the scan: the removal checks again.
        let inside = cache.path().join("frame-index");
        fs::create_dir(&inside).unwrap();
        let name = "a-0123456789abcdef.axidx";
        fs::write(inside.join(name), [0; 5]).unwrap();
        std::os::unix::fs::symlink(&external, inside.join("b-0123456789abcdef.axidx")).unwrap();
        let found = scan(cache.path()).unwrap().locations;
        assert_eq!(found[0].file_count(), 1);
        fs::remove_dir_all(&inside).unwrap();
        std::os::unix::fs::symlink(outside.path(), &inside).unwrap();
        fs::write(outside.path().join(name), [0; 5]).unwrap();
        let cleared = clear(&found);
        assert_eq!(cleared.files, 0);
        assert_eq!(cleared.failures.len(), 1);
        assert!(external.exists() && outside.path().join(name).exists());
    }
}
