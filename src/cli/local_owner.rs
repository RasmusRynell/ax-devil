//! Local credential discovery. Only the process that bound the port publishes a key.
use crate::paths;
use sessions::Secret;
use std::{fs, io::Write};
use tempfile::{NamedTempFile, TempPath};

pub(super) fn publish(port: u16) -> Result<(Secret, TempPath), String> {
    let path = paths::owner_file(port)?;
    let folder = path.parent().ok_or("Missing local credential directory")?;
    let fail = |error: std::io::Error| format!("Cannot publish local owner credential: {error}");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder).map_err(fail)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(folder).map_err(fail)?;
        if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "Expected a private directory (0700): {}",
                folder.display()
            ));
        }
    }
    let secret = Secret::generate();
    let mut file = NamedTempFile::new_in(folder).map_err(fail)?;
    write!(file, "{secret}").map_err(fail)?;
    // Replace a stale credential after a crash, never follow an existing link.
    file.persist(&path).map_err(|error| fail(error.error))?;
    Ok((secret, TempPath::try_from_path(path).map_err(fail)?))
}
