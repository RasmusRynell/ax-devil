//! Overlay transport inputs for adding or editing a live stream.

use crate::credentials::Secret;

/// The MQTT overlay the user chose; empty parts take the defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NewMqtt {
    /// The decoder id.
    pub handler: Option<String>,
    /// The broker host.
    pub broker_host: Option<String>,
    /// The broker port, checked against 1 to 65535.
    pub broker_port: Option<i64>,
    /// The broker user.
    pub broker_user: Option<String>,
    /// The broker password.
    pub broker_pass: Option<Secret>,
    /// The camera's analytics data source.
    pub source_key: Option<String>,
}

/// The DataHub overlay the user chose; empty parts take the defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NewDataHub {
    /// The decoder id.
    pub handler: Option<String>,
    /// The topic.
    pub topic: Option<String>,
    /// The topic's instance, from 1.
    pub channel: Option<i64>,
}

/// The overlay the user chose for a new stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NewLiveOverlay {
    /// Video only.
    None,
    /// Metadata inside the RTSP stream, read by this decoder id; `None` is the default.
    Rtsp {
        /// The decoder id.
        handler: Option<String>,
    },
    /// An MQTT broker.
    Mqtt(NewMqtt),
    /// A DataHub topic.
    DataHub(NewDataHub),
}
