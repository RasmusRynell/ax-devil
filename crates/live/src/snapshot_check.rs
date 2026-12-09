//! Startup advisory check for object-snapshot streams: queries `/config/rest/object-snapshot/v1/enabled` on the
//! camera when any overlay subscribes to object snapshots, and records `LiveWarning::ObjectSnapshotDisabled` if
//! disabled.

use std::sync::Arc;

use api_types::live::LiveWarning;
use tokio::sync::watch;
use workspace::LiveOverlay;

use super::feed::Shared;

/// Spawns a cancellable check when any overlay on `shared` subscribes to object snapshots.
pub(super) fn check_object_snapshots(
    shared: &Arc<Shared>,
    mut stop: watch::Receiver<bool>,
) -> Option<tokio::task::JoinHandle<()>> {
    let wants = is_object_snapshot_overlay(&shared.overlay)
        || shared
            .extra_sessions
            .iter()
            .any(|(overlay, _)| is_object_snapshot_overlay(overlay));
    if !wants {
        return None;
    }
    let shared = Arc::clone(shared);
    Some(tokio::spawn(async move {
        let check = shared.connector.object_snapshot_enabled(&shared.camera);
        let enabled = tokio::select! {
            biased;
            _ = stop.changed() => return,
            enabled = check => enabled,
        };
        if enabled == Some(false) {
            tracing::warn!(
                "Object snapshots are disabled on this camera (/config/rest/object-snapshot/v1). Enable them to receive object snapshot samples."
            );
            shared
                .board
                .warn(LiveWarning::ObjectSnapshotDisabled, shared.clock.now());
        }
    }))
}

fn is_object_snapshot_overlay(overlay: &LiveOverlay) -> bool {
    match overlay {
        LiveOverlay::DataHub { topic, handler, .. } => {
            topic.contains("object_snapshot")
                || handler.eq_ignore_ascii_case("ADF_V1_OBJECT_SNAPSHOT")
        }
        LiveOverlay::Mqtt {
            source_key,
            handler,
            ..
        } => {
            source_key.contains("object_snapshot")
                || handler.eq_ignore_ascii_case("ADF_V1_OBJECT_SNAPSHOT")
        }
        LiveOverlay::Rtsp { handler } => handler.eq_ignore_ascii_case("ADF_V1_OBJECT_SNAPSHOT"),
        LiveOverlay::None => false,
    }
}
