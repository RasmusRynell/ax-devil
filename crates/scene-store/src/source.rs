//! The overlay file as the host holds it: read once, lazily, through the handle that was fingerprinted.

use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use foundation::{CancelToken, Interrupt, UserError};
use handler_api::DecodeError;
use sha2::{Digest, Sha256};

use crate::{io::user_error, stat::Stat};

/// Bytes read from a source between cancellation checks.
const CHUNK: usize = 4 << 20;

/// A source file whose bytes are read on demand. A decoder that streams through [`Self::reader`] (such as a document
/// plugin) never loads the whole file into memory.
pub(crate) struct LazySource {
    path: PathBuf,
    file: File,
    stat: Stat,
    bytes: OnceLock<Vec<u8>>,
    digest: OnceLock<[u8; 32]>,
}

impl LazySource {
    /// `file` is the handle `stat` was taken from.
    pub(crate) fn new(path: PathBuf, file: File, stat: Stat) -> Self {
        Self {
            path,
            file,
            stat,
            bytes: OnceLock::new(),
            digest: OnceLock::new(),
        }
    }

    pub(crate) fn path_buf(&self) -> PathBuf {
        self.path.clone()
    }

    /// SHA-256 of the whole file; reads it only when the decoder did not.
    pub(crate) fn digest(&self, cancel: &CancelToken) -> Result<[u8; 32], Interrupt<UserError>> {
        if let Some(digest) = self.digest.get() {
            return Ok(*digest);
        }
        read_through(&self.file, &self.path, None, cancel)
    }

    /// Whether the file still has the stat it was opened with.
    pub(crate) fn unchanged(&self) -> bool {
        Stat::of(&self.file).is_ok_and(|now| now == self.stat)
    }

    /// A streaming handle to the fingerprinted file, rewound to the start, so a document plugin can read it in
    /// bounded chunks without holding the whole file in memory.
    pub(crate) fn reader(&self, cancel: &CancelToken) -> Result<File, Interrupt<DecodeError>> {
        cancel.check()?;
        let fail = |error: io::Error| {
            Interrupt::Failed(DecodeError(
                user_error("Cannot read the overlay file", &error, &self.path).reason,
            ))
        };
        let mut handle = self.file.try_clone().map_err(fail)?;
        handle.seek(SeekFrom::Start(0)).map_err(fail)?;
        Ok(handle)
    }

    /// The whole file, read once through the handle that was fingerprinted; later calls return the same bytes.
    pub(crate) fn bytes(&self, cancel: &CancelToken) -> Result<&[u8], Interrupt<DecodeError>> {
        cancel.check()?;
        if let Some(bytes) = self.bytes.get() {
            return Ok(bytes);
        }
        let mut bytes = Vec::with_capacity(usize::try_from(self.stat.size).unwrap_or(0));
        let digest = match read_through(&self.file, &self.path, Some(&mut bytes), cancel) {
            Ok(digest) => digest,
            Err(Interrupt::Cancelled) => return Err(Interrupt::Cancelled),
            Err(Interrupt::Failed(error)) => {
                return Err(Interrupt::Failed(DecodeError(error.reason)));
            }
        };
        let _ = self.digest.set(digest);
        Ok(self.bytes.get_or_init(|| bytes))
    }
}

/// A track's own handle on its overlay file, kept to notice that the file was written in place. The artifact is a
/// private snapshot, so reading it never shows an edit; this is what stops a track from serving Scenes of a file that
/// is no longer the one it describes.
pub(crate) struct SourceWatch {
    path: PathBuf,
    file: File,
    stat: Stat,
    rewritten: AtomicBool,
}

impl SourceWatch {
    /// `file` is the handle `stat` was taken from, so the watch follows the file that is decoded.
    pub(crate) fn new(path: PathBuf, file: File, stat: Stat) -> Self {
        Self {
            path,
            file,
            stat,
            rewritten: AtomicBool::new(false),
        }
    }

    /// Whether the file behind the handle has a different size or modification time than when the watch began.
    /// Once true it stays true. The change time is left out on purpose: renaming or replacing the path changes it
    /// but leaves the opened file's content alone, and that handle stays valid.
    pub(crate) fn rewritten(&self) -> bool {
        if self.rewritten.load(Ordering::Acquire) {
            return true;
        }
        let same = Stat::of(&self.file)
            .is_ok_and(|now| now.size == self.stat.size && now.mtime_ns == self.stat.mtime_ns);
        if !same && !self.rewritten.swap(true, Ordering::AcqRel) {
            tracing::warn!(
                file = %self.path.display(),
                "the overlay file changed while open; no longer serving overlays from it"
            );
        }
        !same
    }

    /// Whether the path now names another file than the one this watch holds, as after a writer replaced it by
    /// renaming a new file over it. A track of the old file is still right for those who hold it, but a new open
    /// of the path must read what the path holds now. The path is gone, has another size or modification time than
    /// the held file had when the watch began, or (on Unix) is another device or inode.
    pub(crate) fn replaced(&self) -> bool {
        let Ok(now) = std::fs::metadata(&self.path) else {
            return true;
        };
        if !now.is_file() || is_other(&self.stat, &Stat::from_metadata(&now)) {
            return true;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if let Ok(held) = self.file.metadata() {
                return now.dev() != held.dev() || now.ino() != held.ino();
            }
        }
        false
    }
}

/// Whether `now` is not the file that had `held`: its size or modification time differs. Taken from the path rather
/// than the handle, so it holds on platforms with no file identities, where an atomic replacement still brings a
/// new modification time.
fn is_other(held: &Stat, now: &Stat) -> bool {
    held.size != now.size || held.mtime_ns != now.mtime_ns
}

/// Reads the whole source from its start, hashing it and optionally keeping the bytes; checks for cancellation
/// between chunks.
pub(crate) fn read_through(
    source: &File,
    path: &Path,
    mut keep: Option<&mut Vec<u8>>,
    cancel: &CancelToken,
) -> Result<[u8; 32], Interrupt<UserError>> {
    let fail = |error: io::Error| {
        Interrupt::Failed(user_error("Cannot read the overlay file", &error, path))
    };
    let mut reader = source;
    reader.seek(SeekFrom::Start(0)).map_err(fail)?;
    let mut hasher = Sha256::new();
    let mut chunk = vec![0_u8; CHUNK];
    loop {
        cancel.check()?;
        let read = reader.read(&mut chunk).map_err(fail)?;
        if read == 0 {
            return Ok(hasher.finalize().into());
        }
        hasher.update(&chunk[..read]);
        if let Some(bytes) = keep.as_deref_mut() {
            bytes.extend_from_slice(&chunk[..read]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_with_another_size_or_modification_time_is_another_file() {
        let held = Stat {
            size: 10,
            mtime_ns: 5,
            ctime_ns: Some(7),
        };
        assert!(!is_other(&held, &held));
        // A rename or a metadata change moves the change time and nothing else.
        assert!(!is_other(
            &held,
            &Stat {
                ctime_ns: Some(9),
                ..held
            }
        ));
        assert!(is_other(&held, &Stat { size: 11, ..held }));
        assert!(is_other(
            &held,
            &Stat {
                mtime_ns: 6,
                ..held
            }
        ));
    }
}
