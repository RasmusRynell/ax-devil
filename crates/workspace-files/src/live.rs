//! The live item shared by workspace files, recovery copies and local launches.

use crate::document::Destination;
use foundation::ItemId;
use scene::matching::MatchPolicy;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use workspace::{
    DataHubSettings, KeptTransports, LiveOverlay, LiveRecipe, MqttSettings, Protocol, RtspRoute,
    Secret, Source, StreamUrl,
};

impl Destination<'_> {
    fn password(self, secret: &Secret) -> String {
        match self {
            Self::HandOff => secret.expose(),
            Self::File(_) | Self::Recovery(_) => secret.as_reference().unwrap_or_default(),
        }
        .to_owned()
    }

    fn url(self, url: &StreamUrl) -> StreamUrl {
        match self {
            Self::HandOff => url.clone(),
            Self::File(_) | Self::Recovery(_) => url.without_password(),
        }
    }
}

/// Unreadable items round-trip verbatim. Reject one carrying a literal login before the
/// store can put it in a recovery copy, even when another field failed to parse.
pub(super) fn contains_literal_login(item: &serde_json::Value) -> bool {
    use serde_json::Value;
    let literal = |value: &Value| {
        value
            .as_str()
            .is_some_and(|s| !s.is_empty() && Secret::new(s).as_reference().is_none())
    };
    item["kind"] == "live"
        && (literal(&item["password"])
            || item["url"]
                .as_str()
                .is_some_and(|url| foundation::url_without_password(url) != url.trim())
            || literal(&item["overlay"]["broker_pass"])
            || literal(&item["kept"]["mqtt"]["broker_pass"])
            || item["extra_overlays"]
                .as_array()
                .is_some_and(|extra| extra.iter().any(|o| literal(&o["broker_pass"]))))
}

/// A live stream with credentials projected for its destination.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LiveItem {
    kind: String,
    id: ItemId,
    label: String,
    host: String,
    #[serde(default)]
    username: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    password: String,
    protocol: Protocol,
    #[serde(default)]
    port: u16,
    head: u16,
    rtsp_port: u16,
    /// Absent in files from before the web API route, and when the route is the RTSP port.
    #[serde(default, skip_serializing_if = "is_direct")]
    rtsp_route: RtspRoute,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    url: Option<StreamUrl>,
    overlay: LiveOverlayDto,
    /// Additional overlays attached to the same live stream; absent when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    extra_overlays: Vec<LiveOverlayDto>,
    /// What the overlay modes not chosen hold; absent in files from before it was kept.
    #[serde(default, skip_serializing_if = "KeptDto::is_empty")]
    kept: KeptDto,
    #[serde(default)]
    lane_matching: BTreeMap<String, MatchPolicy>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct KeptDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mqtt: Option<MqttDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    datahub: Option<DataHubDto>,
}

impl KeptDto {
    fn is_empty(&self) -> bool {
        self.mqtt.is_none() && self.datahub.is_none()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct MqttDto {
    broker_host: String,
    broker_port: i64,
    #[serde(default)]
    broker_user: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    broker_pass: String,
    source_key: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DataHubDto {
    topic: String,
    channel: i64,
}

impl KeptDto {
    fn new(kept: &KeptTransports, destination: Destination<'_>) -> Self {
        Self {
            mqtt: kept.mqtt.as_ref().map(|mqtt| MqttDto {
                broker_host: mqtt.broker_host.clone(),
                broker_port: mqtt.broker_port,
                broker_user: mqtt.broker_user.clone(),
                broker_pass: destination.password(&mqtt.broker_pass),
                source_key: mqtt.source_key.clone(),
            }),
            datahub: kept.datahub.as_ref().map(|hub| DataHubDto {
                topic: hub.topic.clone(),
                channel: hub.channel,
            }),
        }
    }
}

impl From<KeptDto> for KeptTransports {
    fn from(kept: KeptDto) -> Self {
        Self {
            mqtt: kept.mqtt.map(|mqtt| MqttSettings {
                broker_host: mqtt.broker_host.trim().to_owned(),
                broker_port: mqtt.broker_port,
                broker_user: mqtt.broker_user,
                broker_pass: Secret::new(mqtt.broker_pass),
                source_key: mqtt.source_key,
            }),
            datahub: kept.datahub.map(|hub| DataHubSettings {
                topic: hub.topic,
                channel: hub.channel,
            }),
        }
    }
}

fn is_direct(route: &RtspRoute) -> bool {
    *route == RtspRoute::Direct
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum LiveOverlayDto {
    None,
    Rtsp {
        #[serde(with = "crate::handler")]
        handler: String,
    },
    Mqtt {
        #[serde(with = "crate::handler")]
        handler: String,
        broker_host: String,
        broker_port: u16,
        #[serde(default)]
        broker_user: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        broker_pass: String,
        source_key: String,
    },
    Datahub {
        #[serde(with = "crate::handler")]
        handler: String,
        topic: String,
        channel: u32,
    },
}

impl LiveOverlayDto {
    fn new(overlay: &LiveOverlay, destination: Destination<'_>) -> Self {
        match overlay {
            LiveOverlay::None => Self::None,
            LiveOverlay::Rtsp { handler } => Self::Rtsp {
                handler: handler.clone(),
            },
            LiveOverlay::Mqtt {
                handler,
                broker_host,
                broker_port,
                broker_user,
                broker_pass,
                source_key,
            } => Self::Mqtt {
                handler: handler.clone(),
                broker_host: broker_host.clone(),
                broker_port: *broker_port,
                broker_user: broker_user.clone(),
                broker_pass: destination.password(broker_pass),
                source_key: source_key.clone(),
            },
            LiveOverlay::DataHub {
                handler,
                topic,
                channel,
            } => Self::Datahub {
                handler: handler.clone(),
                topic: topic.clone(),
                channel: *channel,
            },
        }
    }
}

impl From<LiveOverlayDto> for LiveOverlay {
    fn from(overlay: LiveOverlayDto) -> Self {
        match overlay {
            LiveOverlayDto::None => Self::None,
            LiveOverlayDto::Rtsp { handler } => Self::Rtsp { handler },
            LiveOverlayDto::Mqtt {
                handler,
                broker_host,
                broker_port,
                broker_user,
                broker_pass,
                source_key,
            } => Self::Mqtt {
                handler,
                broker_host: broker_host.trim().to_owned(),
                broker_port,
                broker_user,
                broker_pass: Secret::new(broker_pass),
                source_key,
            },
            LiveOverlayDto::Datahub {
                handler,
                topic,
                channel,
            } => Self::DataHub {
                handler,
                topic,
                channel,
            },
        }
    }
}

impl LiveItem {
    /// The file's form of the live item `id`.
    pub(crate) fn new(
        id: ItemId,
        label: String,
        recipe: &LiveRecipe,
        lane_matching: BTreeMap<String, MatchPolicy>,
        destination: Destination<'_>,
    ) -> Self {
        Self {
            kind: "live".into(),
            id,
            label,
            host: recipe.host.clone(),
            username: recipe.username.clone(),
            password: destination.password(&recipe.password),
            protocol: recipe.protocol,
            port: recipe.port,
            head: recipe.head,
            rtsp_port: recipe.rtsp_port,
            rtsp_route: recipe.rtsp_route,
            resolution: recipe.resolution.clone(),
            url: recipe.url.as_ref().map(|url| destination.url(url)),
            overlay: LiveOverlayDto::new(&recipe.overlay, destination),
            extra_overlays: recipe
                .extra_overlays
                .iter()
                .map(|overlay| LiveOverlayDto::new(overlay, destination))
                .collect(),
            kept: KeptDto::new(&recipe.kept, destination),
            lane_matching,
        }
    }

    /// The item's id, label, source and lane matching.
    pub(crate) fn into_parts(self) -> (ItemId, String, Source, BTreeMap<String, MatchPolicy>) {
        let source = Source::Live(LiveRecipe {
            host: self.host.trim().to_owned(),
            username: self.username,
            password: Secret::new(self.password),
            protocol: self.protocol,
            port: self.port,
            head: self.head,
            rtsp_port: self.rtsp_port,
            rtsp_route: self.rtsp_route,
            resolution: self.resolution,
            url: self.url,
            overlay: self.overlay.into(),
            extra_overlays: self.extra_overlays.into_iter().map(Into::into).collect(),
            kept: self.kept.into(),
        });
        (self.id, self.label, source, self.lane_matching)
    }
}
