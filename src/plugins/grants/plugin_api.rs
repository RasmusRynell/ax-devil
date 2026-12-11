//! `Plugins`-level facade over [`GrantStore`](super::GrantStore), gating grant operations on installed plugins.

use super::{GrantError, ReadGrant};
use api_types::handlers::{
    GrantInfo, GrantKind, GrantListing, PluginSource, PluginStatus, PluginsInfo,
};
use foundation::{ErrorCode, UserError};
use std::path::{Path, PathBuf};

impl crate::plugins::Plugins {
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

    fn ensure_installed(&self, plugin: &str) -> Result<(), GrantError> {
        if crate::plugins::installed_ids(&self.info())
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

    pub(crate) fn reconcile_grants_after_remove(
        &self,
        before: &PluginsInfo,
        after: &PluginsInfo,
        removed_manifest: Option<&Path>,
    ) {
        if after.problem.is_none() && !crate::plugins::has_failed(after) {
            self.grants
                .retain_plugins(&crate::plugins::installed_ids(after));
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
                    PluginSource::Installed { manifest: path, .. },
                    PluginStatus::Loaded { id, .. },
                ) if Path::new(path) == manifest => Some(id.clone()),
                _ => None,
            })
            .or_else(|| plugins::Manifest::load(manifest).ok().map(|m| m.id));
        if let Some(id) = removed_id {
            self.grants.revoke_plugins(&[id]);
        }
    }
}
