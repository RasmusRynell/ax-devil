//! Filesystem containment, recursive directory traversal, and error mapping for plugin grants.

use super::GrantError;
use api_types::handlers::{GrantEntry, GrantKind};
use foundation::{ErrorCode, UserError};
use std::{
    collections::HashSet,
    fs, io,
    path::{Component, Path, PathBuf},
};

/// Maximum entries returned by a single folder listing.
pub(super) const MOST_LIST_ENTRIES: usize = 10_000;
/// Maximum recursion depth for a recursive folder listing.
pub(super) const MOST_LIST_DEPTH: usize = 16;

pub(super) fn display_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

pub(super) fn canonical_root(path: &Path, kind: GrantKind) -> Result<PathBuf, GrantError> {
    let canonical = fs::canonicalize(path).map_err(|error| io_problem(&error, "Grant"))?;
    if canonical != path {
        return Err(GrantError::Invalid(UserError::new(
            ErrorCode::InvalidPath,
            "Granted path now resolves to a different location",
        )));
    }
    let meta = fs::metadata(&canonical).map_err(|error| io_problem(&error, "Grant"))?;
    let matches = match kind {
        GrantKind::File => meta.is_file(),
        GrantKind::Folder => meta.is_dir(),
    };
    if !matches {
        return Err(GrantError::NotFound(UserError::new(
            ErrorCode::FileNotFound,
            "Granted path is no longer available",
        )));
    }
    Ok(canonical)
}

pub(super) fn validate_relative(raw: &str) -> Result<PathBuf, GrantError> {
    if raw.contains('\0') || raw.starts_with('/') || raw.starts_with('\\') {
        return Err(GrantError::Invalid(UserError::new(
            ErrorCode::InvalidPath,
            "Path must be relative to the granted folder",
        )));
    }
    let normalized = raw.replace('\\', "/");
    let mut out = PathBuf::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GrantError::Invalid(UserError::new(
                    ErrorCode::InvalidPath,
                    "Path escapes the granted folder",
                )));
            }
        }
    }
    Ok(out)
}

pub(super) fn resolve_contained(
    root: &Path,
    relative: Option<&Path>,
) -> Result<PathBuf, GrantError> {
    let candidate = match relative {
        Some(rel) if !rel.as_os_str().is_empty() => root.join(rel),
        _ => root.to_path_buf(),
    };
    let canonical = fs::canonicalize(&candidate).map_err(|error| io_problem(&error, "Path"))?;
    if !canonical.starts_with(root) {
        return Err(GrantError::Invalid(UserError::new(
            ErrorCode::InvalidPath,
            "Path escapes the granted folder",
        )));
    }
    Ok(canonical)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn collect_entries(
    root: &Path,
    dir: &Path,
    prefix: &str,
    recursive: bool,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    entries: &mut Vec<GrantEntry>,
    truncated: &mut bool,
) -> Result<(), GrantError> {
    let read = fs::read_dir(dir).map_err(|error| io_problem(&error, "Folder"))?;
    let mut subdirs: Vec<(PathBuf, String)> = Vec::new();
    for item in read.filter_map(Result::ok) {
        if hidden(&item) {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(item.path()) else {
            continue;
        };
        if !canonical.starts_with(root) {
            continue;
        }
        let Ok(meta) = fs::metadata(&canonical) else {
            continue;
        };
        let (kind, size) = if meta.is_dir() {
            (GrantKind::Folder, None)
        } else if meta.is_file() {
            (GrantKind::File, Some(meta.len()))
        } else {
            continue;
        };
        if entries.len() >= MOST_LIST_ENTRIES {
            *truncated = true;
            return Ok(());
        }
        let name = item.file_name().to_string_lossy().into_owned();
        let rel_path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if recursive && kind == GrantKind::Folder {
            if depth < MOST_LIST_DEPTH {
                subdirs.push((canonical, rel_path.clone()));
            } else {
                *truncated = true;
            }
        }
        entries.push(GrantEntry {
            path: rel_path,
            name,
            kind,
            size,
        });
    }
    for (subdir, sub_prefix) in subdirs {
        if entries.len() >= MOST_LIST_ENTRIES {
            *truncated = true;
            break;
        }
        if !visited.insert(subdir.clone()) {
            continue;
        }
        match collect_entries(
            root,
            &subdir,
            &sub_prefix,
            true,
            depth + 1,
            visited,
            entries,
            truncated,
        ) {
            Ok(()) | Err(GrantError::NotFound(_) | GrantError::Forbidden(_)) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub(super) fn posix_path(path: &Path) -> String {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(windows)]
fn hidden(entry: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    entry.file_name().to_string_lossy().starts_with('.')
        || entry
            .metadata()
            .is_ok_and(|meta| meta.file_attributes() & HIDDEN != 0)
}

#[cfg(not(windows))]
fn hidden(entry: &fs::DirEntry) -> bool {
    entry.file_name().to_string_lossy().starts_with('.')
}

pub(super) fn io_problem(error: &io::Error, what: &str) -> GrantError {
    match error.kind() {
        io::ErrorKind::NotFound => GrantError::NotFound(UserError::new(
            ErrorCode::FileNotFound,
            format!("{what} not found"),
        )),
        io::ErrorKind::PermissionDenied => GrantError::Forbidden(UserError::new(
            ErrorCode::FileUnreadable,
            format!("Cannot read {what}"),
        )),
        _ => GrantError::Invalid(UserError::new(
            ErrorCode::InvalidPath,
            format!("Invalid {what}"),
        )),
    }
}
