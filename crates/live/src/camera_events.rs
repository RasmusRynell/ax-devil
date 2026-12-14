//! Current properties for the owner inspecting a camera, separate from a viewer's analytics lane.

use crate::{camera_of, reason};
use api_types::live::{CameraProperty, LiveReason};
use camera::{Feed, LiveEvents, Notification, Status};
use std::time::Duration;
use workspace::ResolvedCamera;

const HEALTH: &str = "tnsaxis:CameraApplicationPlatform/AXISImageHealthAnalytics/";
const SOUND: &str = "tnsaxis:SoundPressureLevel/AboveThresholdUpper";

/// One subscription for both families, owned by the inspector response.
pub struct Inspector {
    stream: LiveEvents,
    epoch: Option<u32>,
}

impl Inspector {
    /// Open only while the inspector is on its events page.
    pub fn open(camera: &ResolvedCamera, timeout: Duration) -> Result<Self, LiveReason> {
        let target = camera_of(camera, timeout).map_err(|error| reason(error.kind))?;
        Ok(Self {
            stream: camera::open_events(&target, &[&format!("{HEALTH}/."), SOUND]),
            epoch: None,
        })
    }

    /// Status takes precedence over queued updates from an old connection.
    pub async fn next_property(&mut self) -> Option<CameraProperty> {
        loop {
            tokio::select! {
                biased;
                changed = self.stream.status.changed() => {
                    changed.ok()?;
                    self.epoch = None;
                    return Some(match &*self.stream.status.borrow_and_update() {
                        Status::Connecting => continue,
                        Status::Closed => return None,
                        Status::Live { epoch } => {
                            self.epoch = Some(*epoch);
                            CameraProperty::Listening
                        }
                        Status::Reconnecting { error, .. } => CameraProperty::Interrupted { reason: reason(error.kind) },
                        Status::Failed(error) => CameraProperty::Failed { reason: reason(error.kind) },
                    });
                }
                item = self.stream.events.recv(), if self.epoch.is_some() => match item? {
                    Feed::Gap { .. } => return Some(CameraProperty::Interrupted { reason: LiveReason::Lost }),
                    Feed::Item(event) if Some(event.epoch) == self.epoch => {
                        if let Some(value) = property(&event) {
                            return Some(value);
                        }
                    }
                    Feed::Item(_) => {}
                }
            }
        }
    }
}

fn property(event: &Notification) -> Option<CameraProperty> {
    if event.topic == SOUND {
        let detected = event.flag("Detected");
        let level = event
            .data
            .get("MaxSPL")
            .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok()))
            .filter(|n| n.is_finite());
        return Some(CameraProperty::Sound {
            input: event.source.get("AudioSource")?.as_str()?.to_owned(),
            detected,
            level,
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn sound_level_keeps_the_input_and_distinguishes_unknown_from_below_threshold() {
            let mut event = Notification {
                epoch: 1,
                topic: SOUND.to_owned(),
                timestamp_ms: 1,
                source: [("AudioSource".to_owned(), "Mic2".into())]
                    .into_iter()
                    .collect(),
                key: Default::default(),
                data: [("MaxSPL".to_owned(), "64.5".into())].into_iter().collect(),
            };
            assert!(matches!(
                property(&event),
                Some(CameraProperty::Sound { detected: None, .. })
            ));
            event.data.insert("Detected".to_owned(), "0".into());
            assert!(matches!(property(&event), Some(CameraProperty::Sound {
                input, detected: Some(false), level: Some(64.5)
            }) if input == "Mic2"));
        }
    }
    let condition = event.topic.strip_prefix(HEALTH)?;
    matches!(
        condition,
        "Block" | "Redirect" | "Blur" | "Under-Exposure" | "Unsuitability"
    )
    .then(|| CameraProperty::Health {
        condition: condition.to_owned(),
        active: event.flag("active"),
    })
}
