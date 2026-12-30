//! Reading and atomically writing one workspace file.

use crate::document::{Destination, from_document, normalize, to_document};
use foundation::{ErrorCode, HostPath, UserError};
use serde_json::Value;
use std::{
    fs, io,
    io::Write,
    path::{Path, PathBuf},
};
use workspace::Workspace;

/// The workspace saved at `path`. A symlink at `path` is read at its target and relative paths anchor to the
/// target's folder.
pub fn load(path: &Path) -> Result<Workspace, UserError> {
    read_file(path).map(|(workspace, _)| workspace)
}

/// A local launch sent directly to the running backend. Contains session credentials. Never write it to disk.
pub fn for_handoff(workspace: &Workspace) -> Value {
    to_document(workspace, Destination::HandOff)
}

/// The workspace in a document [`for_handoff`] made.
pub fn from_json(document: &Value) -> Result<Workspace, String> {
    let bytes = serde_json::to_vec(document).map_err(|error| error.to_string())?;
    from_document(&bytes, "the hand-off", Path::new("")).map(|(workspace, _)| workspace)
}

/// Writes `workspace` to `path`, replacing it only when complete. A symlink at `path` stays a link and its target is
/// written; an existing file keeps its permissions.
pub fn save(workspace: &Workspace, path: &Path) -> Result<(), UserError> {
    let fail = |error: &dyn std::fmt::Display| {
        UserError::new(
            ErrorCode::SaveFailed,
            format!("Could not save {}: {error}", file_name(path)),
        )
        .at(HostPath::new(path))
    };
    let backing = backing(path).map_err(|error| fail(&error))?;
    let document = to_document(workspace, Destination::File(normalize(&backing).parent()));
    write_file(&backing, &document).map_err(|error| fail(&error))
}

/// Writes bookmark CSV atomically like [`save`]. Both the chosen name and the target of a link must name a CSV.
pub fn write_csv(path: &Path, text: &str) -> Result<(), UserError> {
    let fail = |error: &dyn std::fmt::Display| {
        UserError::new(
            ErrorCode::SaveFailed,
            format!("Could not write {}: {error}", path.display()),
        )
        .at(HostPath::new(path))
    };
    let backing = backing(path).map_err(|error| fail(&error))?;
    for candidate in [path, &backing] {
        if !candidate
            .extension()
            .is_some_and(|found| found.eq_ignore_ascii_case("csv"))
        {
            return Err(
                UserError::new(ErrorCode::InvalidPath, "The file must end in .csv")
                    .at(HostPath::new(candidate)),
            );
        }
    }
    write_atomically(&backing, |file| file.write_all(text.as_bytes())).map_err(|error| fail(&error))
}

/// The file `path` stands for: its target when it is a symlink.
fn backing(path: &Path) -> io::Result<PathBuf> {
    if fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink()) {
        fs::canonicalize(path)
    } else {
        std::path::absolute(path)
    }
}

pub(crate) fn file_name(path: &Path) -> String {
    path.file_name()
        .map_or_else(String::new, |name| name.to_string_lossy().into_owned())
}

/// Reads the document at `path`: the workspace and, in a recovery copy, the file it recovers.
pub(crate) fn read_file(path: &Path) -> Result<(Workspace, Option<PathBuf>), UserError> {
    let name = file_name(path);
    let at = |code, reason| UserError::new(code, reason).at(HostPath::new(path));
    let unreadable = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound => at(ErrorCode::FileNotFound, format!("{name} was not found.")),
        _ => at(
            ErrorCode::FileUnreadable,
            format!("Cannot read {name}: {error}"),
        ),
    };
    let backing = backing(path).map_err(unreadable)?;
    let bytes = fs::read(&backing).map_err(unreadable)?;
    let base = normalize(&backing);
    from_document(&bytes, &name, base.parent().unwrap_or(&base))
        .map_err(|reason| at(ErrorCode::WorkspaceInvalid, reason))
}

/// Writes `document` to the file `backing` as pretty JSON.
pub(crate) fn write_file(backing: &Path, document: &Value) -> io::Result<()> {
    write_atomically(backing, |file| write_json(file, document))
}

pub(crate) fn write_json(file: &mut fs::File, document: &Value) -> io::Result<()> {
    let mut text = serde_json::to_string_pretty(document)?;
    text.push('\n');
    file.write_all(text.as_bytes())
}

/// Replaces `backing` only after a temporary file in its folder has been written and synced.
/// A new file is 0600 on Unix; an existing one keeps its permissions. Creates no folders.
pub(crate) fn write_atomically(
    backing: &Path,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> io::Result<()> {
    let folder = backing
        .parent()
        .filter(|folder| !folder.as_os_str().is_empty());
    let mut temp = tempfile::NamedTempFile::new_in(folder.unwrap_or(Path::new(".")))?;
    if let Ok(existing) = fs::metadata(backing) {
        temp.as_file().set_permissions(existing.permissions())?;
    }
    write(temp.as_file_mut())?;
    temp.as_file().sync_all()?;
    temp.persist(backing).map_err(|error| error.error)?;
    Ok(())
}
