//! The artifact file while it is being written, and where it ends up.

use std::{
    fs::File,
    io,
    path::{Path, PathBuf},
};

use tempfile::NamedTempFile;

use crate::io::create_private_dir;

/// The artifact file while it is being written.
pub(crate) enum Output {
    /// A temporary sibling of the final path; dropping it removes it.
    Named {
        temp: NamedTempFile,
        target: PathBuf,
    },
    Anonymous(File),
}

impl Output {
    /// The artifact and its writer. Windows seek_read moves the cursor shared by clones, so the writer
    /// needs an independent handle before any reader can see the first records.
    pub(crate) fn create(target: Option<&Path>) -> io::Result<(Self, File)> {
        if let Some(target) = target {
            match temporary_beside(target) {
                Ok(temp) => {
                    #[cfg(windows)]
                    let writer = temp.reopen()?;
                    #[cfg(unix)]
                    let writer = temp.as_file().try_clone()?;
                    return Ok((
                        Self::Named {
                            temp,
                            target: target.to_path_buf(),
                        },
                        writer,
                    ));
                }
                Err(error) => {
                    tracing::warn!(cache = %target.display(), %error, "scene cache folder is not writable; keeping the artifact in a temporary file");
                }
            }
        }
        #[cfg(windows)]
        {
            let temp = NamedTempFile::new()?;
            let writer = temp.reopen()?;
            Ok((Self::Anonymous(temp.into_file()), writer))
        }
        #[cfg(unix)]
        {
            let writer = tempfile::tempfile()?;
            Ok((Self::Anonymous(writer.try_clone()?), writer))
        }
    }

    /// Another handle for positioned reads.
    pub(crate) fn handle(&self) -> io::Result<File> {
        match self {
            Self::Named { temp, .. } => temp.as_file().try_clone(),
            Self::Anonymous(file) => file.try_clone(),
        }
    }

    /// The folder a named artifact lives in, where scratch files of the build go.
    pub(crate) fn folder(&self) -> Option<PathBuf> {
        match self {
            Self::Named { target, .. } => target.parent().map(Path::to_path_buf),
            Self::Anonymous(_) => None,
        }
    }

    /// The path the artifact is stored at once it is complete, if it has one.
    pub(crate) fn target(&self) -> Option<&Path> {
        match self {
            Self::Named { target, .. } => Some(target),
            Self::Anonymous(_) => None,
        }
    }

    /// Moves a named file into place and returns the handle to read it through.
    pub(crate) fn publish(self) -> File {
        match self {
            Self::Anonymous(file) => file,
            Self::Named { temp, target } => match persist(temp, &target) {
                Ok(file) => file,
                Err((file, error)) => {
                    tracing::warn!(artifact = %target.display(), %error, "could not store the scene artifact; keeping it for this session only");
                    file
                }
            },
        }
    }
}

/// Replace the artifact while readers still hold the previous generation. On Windows std::fs::rename
/// supports replacing an open file, where NamedTempFile::persist uses only MoveFileExW.
pub(crate) fn persist(temp: NamedTempFile, target: &Path) -> Result<File, (File, io::Error)> {
    let (file, path) = temp.keep().map_err(|e| (e.file.into_file(), e.error))?;
    if let Err(error) = std::fs::rename(&path, target) {
        let _ = std::fs::remove_file(path);
        return Err((file, error));
    }
    Ok(file)
}

/// A temporary file in the folder of `target`, private to the user.
pub(crate) fn temporary_beside(target: &Path) -> io::Result<NamedTempFile> {
    let Some(folder) = target.parent() else {
        return Err(io::Error::other("the artifact path has no folder"));
    };
    create_private_dir(folder)?;
    tempfile::Builder::new()
        .prefix(".axscene-")
        .suffix(".tmp")
        .tempfile_in(folder)
}
