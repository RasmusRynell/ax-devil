use super::*;
use serde_json::json;
use workspace_files::{Recents, RecoveryFolder};

#[tokio::test]
async fn offline_favorites_survive_recent_eviction_and_reopening_under_another_name() {
    let dir = tempfile::tempdir().unwrap();
    let window = || {
        WorkspaceFiles::new(Some(super::super::WorkspaceStorage {
            recents: Recents::new(dir.path().join("workspaces.json")),
            recovery: RecoveryFolder::new(dir.path().join("recovery")),
        }))
    };
    let files = window();
    let playlist = |label: &str| ItemRecipe::Playlist {
        resolver: "folders".into(),
        settings: serde_json::from_value(json!({"folder":"/gate"})).unwrap(),
        label: Some(label.into()),
    };
    files.remember(vec![playlist("Gate")]).await;
    let id = files.offline(None).await.unwrap().remove(0).id;
    files
        .offline(Some(OfflineChange::Favorite {
            id: id.clone(),
            favorite: true,
        }))
        .await
        .unwrap();
    files.remember(vec![playlist("Renamed")]).await;
    let list = window()
        .offline(Some(OfflineChange::Duplicate {
            recipe: playlist("Copy"),
        }))
        .await
        .unwrap();
    assert_eq!(list.len(), 2);
    assert_ne!(list[0].id, list[1].id);
    files
        .remember(
            (0..21)
                .map(|i| ItemRecipe::Video {
                    path: format!("/gate/{i}.mp4"),
                    label: None,
                    overlays: vec![],
                })
                .collect(),
        )
        .await;
    let list = window().offline(None).await.unwrap();
    assert_eq!(list.len(), 22);
    assert!(
        list.iter()
            .any(|entry| entry.id == id && entry.favorite && entry.name == "Gate")
    );
    assert!(
        list.iter()
            .any(|entry| entry.favorite && entry.name == "Copy")
    );
    assert!(!list.iter().any(|entry| entry.name == "0.mp4"));
    for setup in list.into_iter().filter(|setup| setup.favorite) {
        files
            .offline(Some(OfflineChange::Favorite {
                id: setup.id,
                favorite: false,
            }))
            .await
            .unwrap();
    }
    let recent = window().offline(None).await.unwrap();
    assert_eq!(recent.len(), 20);
    assert_eq!(recent[1].name, "20.mp4", "the two names share one recent");
}

#[tokio::test]
async fn offline_rejects_live_edits_without_losing_the_original() {
    let dir = tempfile::tempdir().unwrap();
    let files = WorkspaceFiles::new(Some(super::super::WorkspaceStorage {
        recents: Recents::new(dir.path().join("workspaces.json")),
        recovery: RecoveryFolder::new(dir.path().join("recovery")),
    }));
    files
        .remember(vec![ItemRecipe::Video {
            path: "/gate/clip.mp4".into(),
            label: None,
            overlays: vec![],
        }])
        .await;
    let id = files.offline(None).await.unwrap().remove(0).id;
    assert!(
        files
            .offline(Some(OfflineChange::Edit {
                id,
                recipe: ItemRecipe::Live(Box::default()),
            }))
            .await
            .is_err()
    );
    assert_eq!(files.offline(None).await.unwrap()[0].name, "clip.mp4");
}
