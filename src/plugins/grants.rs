//! Persistent, capability-scoped file and folder grants for sandboxed plugin views.
//!
//! A plugin view never names a host path directly. When the Owner chooses a file or folder through the host picker,
//! [`GrantStore::create`] records `(plugin, kind, canonical_path)` under a random opaque token and returns only
//! `{grant, kind, name}`. Subsequent [`GrantStore::list`] and [`GrantStore::read`] calls require both the owning
//! plugin id and the grant token, re-canonicalize the target, and verify containment beneath the granted root.

mod fs_ops;

use api_types::handlers::{GrantInfo, GrantKind, GrantListing};
use foundation::{ErrorCode, UserError};
use fs_ops::{
    canonical_root, collect_entries, display_name, io_problem, posix_path, resolve_contained,
    validate_relative,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
};

/// On-disk schema version for `plugin-grants.json`.
const VERSION: u32 = 1;
/// Maximum persisted grants per plugin; oldest grants are evicted when exceeded.
const MOST_GRANTS_PER_PLUGIN: usize = 64;
/// Maximum bytes returned by a single file read (64 MiB); larger files must be read in chunks.
pub(crate) const MOST_READ_BYTES: u64 = 64 << 20;

/// Failure returned by a grant operation, mapped to an HTTP status by the route layer.
#[derive(Debug)]
pub(crate) enum GrantError {
    /// Unknown plugin/grant or the granted file/folder no longer exists.
    NotFound(UserError),
    /// Invalid request arguments, non-relative path, or path escaping the grant root.
    Invalid(UserError),
    /// Permission denied reading the granted path.
    Forbidden(UserError),
    /// Requested file or slice exceeds [`MOST_READ_BYTES`].
    TooLarge(UserError),
    /// Unexpected storage or I/O error.
    Internal(UserError),
}

/// Bytes read from a granted file, together with its full size and guessed MIME type.
pub(crate) struct ReadGrant {
    pub(crate) bytes: Vec<u8>,
    pub(crate) total_size: u64,
    pub(crate) content_type: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredGrant {
    id: String,
    plugin: String,
    kind: GrantKind,
    path: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct GrantFile {
    version: u32,
    grants: Vec<StoredGrant>,
}

/// Persisted table of opaque file/folder grants, owned by [`super::Plugins`].
pub(crate) struct GrantStore {
    /// Backing file (`plugin-grants.json` beside `plugins.json`), or `None` for in-memory-only tests.
    file: Option<PathBuf>,
    grants: Mutex<Vec<StoredGrant>>,
}

impl GrantStore {
    /// Loads persisted grants from `file` when present, or starts empty.
    pub(crate) fn new(file: Option<PathBuf>) -> Self {
        let grants = file
            .as_deref()
            .and_then(|path| load_grants(path).transpose())
            .transpose()
            .unwrap_or_else(|error| {
                tracing::warn!("Could not load plugin grants: {error}");
                None
            })
            .unwrap_or_default();
        Self {
            file,
            grants: Mutex::new(grants),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Vec<StoredGrant>> {
        self.grants.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Creates (or reuses) a grant for `plugin` pointing at the absolute host `path`.
    pub(crate) fn create(
        &self,
        plugin: &str,
        path: &Path,
        kind: GrantKind,
    ) -> Result<GrantInfo, GrantError> {
        if !path.is_absolute() {
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidPath,
                "Path must be absolute",
            )));
        }
        let canonical = fs::canonicalize(path).map_err(|error| io_problem(&error, "Path"))?;
        let meta = fs::metadata(&canonical).map_err(|error| io_problem(&error, "Path"))?;
        match kind {
            GrantKind::File if !meta.is_file() => {
                return Err(GrantError::Invalid(UserError::new(
                    ErrorCode::InvalidPath,
                    "Selected path is not a regular file",
                )));
            }
            GrantKind::Folder if !meta.is_dir() => {
                return Err(GrantError::Invalid(UserError::new(
                    ErrorCode::InvalidPath,
                    "Selected path is not a folder",
                )));
            }
            _ => {}
        }

        let name = display_name(&canonical);
        let mut grants = self.lock();
        self.sync_from_disk(&mut grants);
        if let Some(pos) = grants.iter().position(|entry| {
            entry.plugin == plugin && entry.kind == kind && entry.path == canonical
        }) {
            let existing = grants.remove(pos);
            let id = existing.id.clone();
            grants.push(existing);
            self.save(&grants)?;
            return Ok(GrantInfo {
                grant: id,
                kind,
                name,
            });
        }

        let id = foundation::random_token();
        let mut next = grants.clone();
        next.push(StoredGrant {
            id: id.clone(),
            plugin: plugin.to_owned(),
            kind,
            path: canonical,
        });
        enforce_plugin_cap(&mut next, plugin);
        self.save(&next)?;
        *grants = next;
        Ok(GrantInfo {
            grant: id,
            kind,
            name,
        })
    }

    /// Reloads persisted grants from disk (picking up external revocations) and, when `active` is known, drops any
    /// grants belonging to plugins not in `active`.
    pub(crate) fn reconcile(&self, active: Option<&[String]>) {
        let mut grants = self.lock();
        self.sync_from_disk(&mut grants);
        if let Some(active) = active {
            let before = grants.len();
            grants.retain(|entry| active.iter().any(|id| id == &entry.plugin));
            if grants.len() != before
                && let Err(error) = self.save(&grants)
            {
                tracing::warn!("Could not persist plugin grants after reconcile: {error:?}");
            }
        }
    }

    /// Returns existing grants owned by `plugin`, ordered most-recently-used first.
    pub(crate) fn list_for_plugin(&self, plugin: &str) -> Vec<GrantInfo> {
        let candidates: Vec<_> = {
            let grants = self.lock();
            grants
                .iter()
                .rev()
                .filter(|entry| entry.plugin == plugin)
                .map(|entry| (entry.id.clone(), entry.kind, entry.path.clone()))
                .collect()
        };
        candidates
            .into_iter()
            .filter_map(|(grant, kind, path)| {
                let meta = fs::metadata(&path).ok()?;
                let valid = match kind {
                    GrantKind::File => meta.is_file(),
                    GrantKind::Folder => meta.is_dir(),
                };
                valid.then(|| GrantInfo {
                    grant,
                    kind,
                    name: display_name(&path),
                })
            })
            .collect()
    }

    /// Drops grants for any plugin not in `active` (called when a plugin is removed and all remaining plugins loaded).
    pub(crate) fn retain_plugins(&self, active: &[String]) {
        self.reconcile(Some(active));
    }

    /// Drops grants for the named plugins while preserving all others (used when removing a plugin while another
    /// installed plugin is temporarily failing to load).
    pub(crate) fn revoke_plugins(&self, ids: &[String]) {
        let mut grants = self.lock();
        self.sync_from_disk(&mut grants);
        if ids.is_empty() {
            return;
        }
        let before = grants.len();
        grants.retain(|entry| !ids.iter().any(|id| id == &entry.plugin));
        if grants.len() != before
            && let Err(error) = self.save(&grants)
        {
            tracing::warn!("Could not persist plugin grants after revoke: {error:?}");
        }
    }

    fn sync_from_disk(&self, grants: &mut Vec<StoredGrant>) {
        let Some(path) = self.file.as_deref() else {
            return;
        };
        match load_grants(path) {
            Ok(Some(loaded)) => *grants = loaded,
            Ok(None) => grants.clear(),
            Err(error) => tracing::warn!("Could not reload plugin grants: {error}"),
        }
    }

    /// Lists files and folders inside a folder grant (optionally under `subpath` and/or recursively).
    pub(crate) fn list(
        &self,
        plugin: &str,
        grant_id: &str,
        subpath: Option<&str>,
        recursive: bool,
    ) -> Result<GrantListing, GrantError> {
        let grant = self.lookup(plugin, grant_id)?;
        if grant.kind != GrantKind::Folder {
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidPath,
                "Grant is a file, not a folder",
            )));
        }
        let root = canonical_root(&grant.path, GrantKind::Folder)?;
        let start_rel = match subpath.filter(|text| !text.is_empty()) {
            Some(text) => Some(validate_relative(text)?),
            None => None,
        };
        let start_dir = resolve_contained(&root, start_rel.as_deref())?;
        if !fs::metadata(&start_dir)
            .map_err(|error| io_problem(&error, "Folder"))?
            .is_dir()
        {
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidPath,
                "Path is not a folder",
            )));
        }

        let mut entries = Vec::new();
        let mut truncated = false;
        let mut visited = HashSet::new();
        visited.insert(start_dir.clone());
        let base_prefix = start_rel.as_deref().map(posix_path).unwrap_or_default();
        collect_entries(
            &root,
            &start_dir,
            &base_prefix,
            recursive,
            0,
            &mut visited,
            &mut entries,
            &mut truncated,
        )?;
        entries.sort_by_cached_key(|entry| {
            (entry.kind != GrantKind::Folder, entry.path.to_lowercase())
        });
        Ok(GrantListing { entries, truncated })
    }

    /// Reads bytes (optionally a slice from `offset` of at most `length`) from a granted file or a file inside a
    /// granted folder.
    pub(crate) fn read(
        &self,
        plugin: &str,
        grant_id: &str,
        subpath: Option<&str>,
        offset: Option<u64>,
        length: Option<u64>,
    ) -> Result<ReadGrant, GrantError> {
        let grant = self.lookup(plugin, grant_id)?;
        let root = canonical_root(&grant.path, grant.kind)?;
        let target = match grant.kind {
            GrantKind::File => {
                if subpath.is_some_and(|text| !text.is_empty()) {
                    return Err(GrantError::Invalid(UserError::new(
                        ErrorCode::InvalidPath,
                        "A file grant does not take a subpath",
                    )));
                }
                root
            }
            GrantKind::Folder => {
                let raw = subpath.filter(|text| !text.is_empty()).ok_or_else(|| {
                    GrantError::Invalid(UserError::new(
                        ErrorCode::InvalidPath,
                        "A folder grant requires a relative file path",
                    ))
                })?;
                let rel = validate_relative(raw)?;
                resolve_contained(&root, Some(&rel))?
            }
        };

        // Check regular file before opening so a FIFO or device node never blocks the thread.
        let meta = fs::metadata(&target).map_err(|error| io_problem(&error, "File"))?;
        if !meta.is_file() {
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidPath,
                "Path is not a regular file",
            )));
        }

        let mut file = File::open(&target).map_err(|error| io_problem(&error, "File"))?;
        let file_meta = file
            .metadata()
            .map_err(|error| io_problem(&error, "File"))?;
        if !file_meta.is_file() {
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidPath,
                "Path is not a regular file",
            )));
        }
        let total_size = file_meta.len();
        let start = offset.unwrap_or(0);
        if start > total_size {
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidRequest,
                "Read offset is past end of file",
            )));
        }
        let available = total_size - start;
        let to_read = match length {
            Some(requested) if requested > MOST_READ_BYTES => {
                return Err(GrantError::TooLarge(UserError::new(
                    ErrorCode::InvalidRequest,
                    format!("Requested read exceeds {MOST_READ_BYTES} bytes"),
                )));
            }
            Some(requested) => requested.min(available),
            None if available > MOST_READ_BYTES => {
                return Err(GrantError::TooLarge(UserError::new(
                    ErrorCode::InvalidRequest,
                    format!(
                        "File exceeds {MOST_READ_BYTES} bytes; pass offset and length to read in chunks"
                    ),
                )));
            }
            None => available,
        };

        if start > 0 {
            file.seek(SeekFrom::Start(start))
                .map_err(|error| io_problem(&error, "File"))?;
        }
        let mut bytes = Vec::with_capacity(to_read as usize);
        file.take(to_read)
            .read_to_end(&mut bytes)
            .map_err(|error| io_problem(&error, "File"))?;
        let content_type = mime_guess::from_path(&target)
            .first_or_octet_stream()
            .to_string();
        Ok(ReadGrant {
            bytes,
            total_size,
            content_type,
        })
    }

    /// Resolves a plugin-owned grant to its canonical path after verifying its kind and existence on disk.
    pub(crate) fn resolve(
        &self,
        plugin: &str,
        grant_id: &str,
        expected: GrantKind,
    ) -> Result<PathBuf, GrantError> {
        let grant = self.lookup(plugin, grant_id)?;
        if grant.kind != expected {
            let need = match expected {
                GrantKind::File => "a file",
                GrantKind::Folder => "a folder",
            };
            return Err(GrantError::Invalid(UserError::new(
                ErrorCode::InvalidRequest,
                format!("Grant does not refer to {need}"),
            )));
        }
        canonical_root(&grant.path, expected)
    }

    fn lookup(&self, plugin: &str, grant_id: &str) -> Result<StoredGrant, GrantError> {
        self.lock()
            .iter()
            .find(|entry| entry.id == grant_id && entry.plugin == plugin)
            .cloned()
            .ok_or_else(|| {
                GrantError::NotFound(UserError::new(
                    ErrorCode::ContentNotFound,
                    "Grant not found",
                ))
            })
    }

    fn save(&self, grants: &[StoredGrant]) -> Result<(), GrantError> {
        let Some(path) = &self.file else {
            return Ok(());
        };
        let folder = path.parent().unwrap_or_else(|| Path::new("."));
        fs::create_dir_all(folder).map_err(save_error)?;
        let doc = GrantFile {
            version: VERSION,
            grants: grants.to_vec(),
        };
        let text = serde_json::to_string_pretty(&doc).map_err(|error| {
            GrantError::Internal(UserError::new(ErrorCode::Internal, error.to_string()))
        })?;
        let mut temp = tempfile::Builder::new()
            .prefix(".plugin-grants-")
            .tempfile_in(folder)
            .map_err(save_error)?;
        temp.write_all(text.as_bytes()).map_err(save_error)?;
        temp.write_all(b"\n").map_err(save_error)?;
        temp.as_file().sync_all().map_err(save_error)?;
        temp.persist(path)
            .map_err(|error| save_error(error.error))?;
        Ok(())
    }
}

impl super::Plugins {
    /// Creates (or reuses) a scoped file/folder grant for an installed plugin. Blocking.
    pub(crate) fn create_grant(
        &self,
        plugin: &str,
        path: &Path,
        kind: GrantKind,
    ) -> Result<GrantInfo, GrantError> {
        self.ensure_installed(plugin)?;
        self.grants.create(plugin, path, kind)
    }

    /// Returns existing grants owned by `plugin`, ordered most-recently-used first. Blocking.
    pub(crate) fn list_grants(&self, plugin: &str) -> Vec<GrantInfo> {
        if self.ensure_installed(plugin).is_err() {
            return Vec::new();
        }
        self.grants.list_for_plugin(plugin)
    }

    /// Lists entries under a folder grant owned by `plugin`. Blocking.
    pub(crate) fn list_grant(
        &self,
        plugin: &str,
        grant: &str,
        subpath: Option<&str>,
        recursive: bool,
    ) -> Result<GrantListing, GrantError> {
        self.ensure_installed(plugin)?;
        self.grants.list(plugin, grant, subpath, recursive)
    }

    /// Reads bytes from a file grant or a file inside a folder grant owned by `plugin`. Blocking.
    pub(crate) fn read_grant(
        &self,
        plugin: &str,
        grant: &str,
        subpath: Option<&str>,
        offset: Option<u64>,
        length: Option<u64>,
    ) -> Result<ReadGrant, GrantError> {
        self.ensure_installed(plugin)?;
        self.grants.read(plugin, grant, subpath, offset, length)
    }

    /// Resolves a grant token owned by `plugin` to its canonical host path. Blocking.
    pub(crate) fn resolve_grant(
        &self,
        plugin: &str,
        grant: &str,
        expected: GrantKind,
    ) -> Result<PathBuf, GrantError> {
        self.ensure_installed(plugin)?;
        self.grants.resolve(plugin, grant, expected)
    }

    pub(super) fn ensure_installed(&self, plugin: &str) -> Result<(), GrantError> {
        if super::installed_ids(&self.info())
            .iter()
            .any(|id| id == plugin)
        {
            Ok(())
        } else {
            Err(GrantError::NotFound(UserError::new(
                ErrorCode::UnknownHandler,
                format!("No installed plugin '{plugin}'"),
            )))
        }
    }

    pub(super) fn reconcile_grants_after_remove(
        &self,
        before: &api_types::handlers::PluginsInfo,
        after: &api_types::handlers::PluginsInfo,
        removed_manifest: Option<&Path>,
    ) {
        if after.problem.is_none() && !super::has_failed(after) {
            self.grants.retain_plugins(&super::installed_ids(after));
            return;
        }
        let Some(manifest) = removed_manifest else {
            return;
        };
        let removed_id = before
            .plugins
            .iter()
            .find_map(|plugin| match (&plugin.source, &plugin.status) {
                (
                    api_types::handlers::PluginSource::Installed { manifest: path, .. },
                    api_types::handlers::PluginStatus::Loaded { id, .. },
                ) if Path::new(path) == manifest => Some(id.clone()),
                _ => None,
            })
            .or_else(|| plugins::Manifest::load(manifest).ok().map(|m| m.id));
        if let Some(id) = removed_id {
            self.grants.revoke_plugins(&[id]);
        }
    }
}

fn load_grants(path: &Path) -> io::Result<Option<Vec<StoredGrant>>> {
    match fs::read_to_string(path) {
        Ok(text) => {
            let parsed: GrantFile = serde_json::from_str(&text)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            if parsed.version != VERSION {
                return Ok(None);
            }
            Ok(Some(parsed.grants))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn enforce_plugin_cap(grants: &mut Vec<StoredGrant>, plugin: &str) {
    let count = grants.iter().filter(|entry| entry.plugin == plugin).count();
    let mut excess = count.saturating_sub(MOST_GRANTS_PER_PLUGIN);
    if excess == 0 {
        return;
    }
    grants.retain(|entry| {
        if entry.plugin == plugin && excess > 0 {
            excess -= 1;
            false
        } else {
            true
        }
    });
}

fn save_error(error: io::Error) -> GrantError {
    GrantError::Internal(UserError::new(
        ErrorCode::SaveFailed,
        format!("Could not save plugin grants: {error}"),
    ))
}

#[cfg(test)]
mod tests;
