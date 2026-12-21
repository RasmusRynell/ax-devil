//! The owner's recent workspaces and favorites.

use crate::{AppState, Failure, rejected};
use api_types::workspace::{Favorite, FavoriteChange, RecentWorkspace};
use axum::{Json, extract::State, http::StatusCode};

pub(super) async fn favorites(
    State(state): State<AppState>,
) -> Result<Json<Vec<Favorite>>, Failure> {
    state
        .files
        .favorites()
        .await
        .map(Json)
        .map_err(favorites_error)
}

pub(super) async fn change_favorites(
    State(state): State<AppState>,
    Json(change): Json<FavoriteChange>,
) -> Result<Json<Vec<Favorite>>, Failure> {
    state
        .files
        .change_favorites(
            change,
            state.plugins,
            crate::session::live::defaults(&state.settings.state()),
        )
        .await
        .map(Json)
        .map_err(favorites_error)
}

fn favorites_error(error: std::io::Error) -> Failure {
    let status = if error.kind() == std::io::ErrorKind::InvalidInput {
        StatusCode::BAD_REQUEST
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    rejected(status, format!("Could not access favorites: {error}"))
}

/// The workspace files opened or saved lately, newest first. They may no longer exist; opening one that is gone
/// removes it from the list.
pub(crate) async fn recent(State(state): State<AppState>) -> Json<Vec<RecentWorkspace>> {
    let files = std::sync::Arc::clone(&state.files);
    let list = tokio::task::spawn_blocking(move || files.recent())
        .await
        .unwrap_or_default();
    let home = std::env::home_dir();
    Json(
        list.into_iter()
            .map(|recent| RecentWorkspace {
                folder: recent.display_folder(home.as_deref()),
                name: recent
                    .recovers
                    .as_ref()
                    .unwrap_or(&recent.path)
                    .file_name()
                    .map_or_else(String::new, |name| name.to_string_lossy().into_owned()),
                path: recent.path.to_string_lossy().into_owned(),
                used_ms: recent.used_ms,
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{session::WorkspaceStorage, test_support::TestApp};
    use workspace_files::{Recents, RecoveryFolder};

    #[tokio::test]
    async fn a_recent_uses_only_its_requesting_audiences_home_authority() {
        let app = TestApp::new();
        let folder = tempfile::tempdir().unwrap();
        let recents = Recents::new(folder.path().join("recent.json"));
        // No workspace file is read or written; the home belongs to scripts/isolated.
        let home = std::env::home_dir().unwrap();
        recents
            .record(&home.join("reviews/gate.ax-devil.workspace"), 1)
            .unwrap();
        let state = app.state.clone().with_workspace_storage(WorkspaceStorage {
            recents,
            recovery: RecoveryFolder::new(folder.path().join("unsaved")),
        });
        let Json(items) = recent(State(state)).await;
        assert_eq!(items[0].folder, "~/reviews");
    }
}
