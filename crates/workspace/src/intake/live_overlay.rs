//! Overlay transport inputs for adding or editing a live stream, as a request carries them.

use crate::{
    credentials::Secret,
    live::{DataHubSettings, LiveOverlay, MqttSettings},
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The MQTT settings the user entered, for the overlay or kept while another mode is chosen; empty parts take the
/// defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(optional_fields, rename = "KeptMqttWire")]
pub struct NewMqtt {
    /// The broker host.
    pub broker_host: Option<String>,
    /// The broker port, checked against 1 to 65535.
    #[ts(type = "number", optional)]
    pub broker_port: Option<i64>,
    /// The broker user.
    pub broker_user: Option<String>,
    /// The broker password.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_pass: Option<Secret>,
    /// The camera's analytics data source.
    pub source_key: Option<String>,
}

/// The DataHub settings the user entered, for the overlay or kept while another mode is chosen; empty parts take the
/// defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(optional_fields, rename = "KeptDataHubWire")]
pub struct NewDataHub {
    /// The topic.
    pub topic: Option<String>,
    /// The topic's instance, from 1.
    #[ts(type = "number", optional)]
    pub channel: Option<i64>,
}

/// The overlay the user chose for a new stream; a decoder id left out takes the default.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "lowercase")]
#[ts(optional_fields, rename = "NewLiveOverlayWire")]
pub enum NewLiveOverlay {
    /// Video only.
    None,
    /// Metadata inside the RTSP stream.
    Rtsp {
        /// The decoder id.
        #[serde(default)]
        handler: Option<String>,
    },
    /// An MQTT broker.
    Mqtt {
        /// The decoder id.
        #[serde(default)]
        handler: Option<String>,
        /// The broker.
        #[serde(flatten)]
        #[ts(flatten)]
        broker: NewMqtt,
    },
    /// A DataHub topic.
    DataHub {
        /// The decoder id.
        #[serde(default)]
        handler: Option<String>,
        /// The topic.
        #[serde(flatten)]
        #[ts(flatten)]
        datahub: NewDataHub,
    },
}

/// The settings as a client may be shown them: a literal password is left out.
impl From<&MqttSettings> for NewMqtt {
    fn from(mqtt: &MqttSettings) -> Self {
        Self {
            broker_host: Some(mqtt.broker_host.clone()),
            broker_port: Some(mqtt.broker_port),
            broker_user: Some(mqtt.broker_user.clone()),
            broker_pass: mqtt.broker_pass.shareable(),
            source_key: Some(mqtt.source_key.clone()),
        }
    }
}

impl From<&DataHubSettings> for NewDataHub {
    fn from(hub: &DataHubSettings) -> Self {
        Self {
            topic: Some(hub.topic.clone()),
            channel: Some(hub.channel),
        }
    }
}

/// The overlay as a client may be shown it: a literal broker password is left out.
impl From<&LiveOverlay> for NewLiveOverlay {
    fn from(overlay: &LiveOverlay) -> Self {
        match overlay {
            LiveOverlay::None => Self::None,
            LiveOverlay::Rtsp { handler } => Self::Rtsp {
                handler: Some(handler.clone()),
            },
            LiveOverlay::Mqtt {
                handler,
                broker_host,
                broker_port,
                broker_user,
                broker_pass,
                source_key,
            } => Self::Mqtt {
                handler: Some(handler.clone()),
                broker: NewMqtt {
                    broker_host: Some(broker_host.clone()),
                    broker_port: Some(i64::from(*broker_port)),
                    broker_user: Some(broker_user.clone()),
                    broker_pass: broker_pass.shareable(),
                    source_key: Some(source_key.clone()),
                },
            },
            LiveOverlay::DataHub {
                handler,
                topic,
                channel,
            } => Self::DataHub {
                handler: Some(handler.clone()),
                datahub: NewDataHub {
                    topic: Some(topic.clone()),
                    channel: Some(i64::from(*channel)),
                },
            },
        }
    }
}
