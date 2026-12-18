//! What the live form asks a camera and the network scan answers: the connection a question is about, the sizes,
//! sources and topics a camera offers, and the cameras the scan found.

use super::LiveReason;
use foundation::ItemId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use workspace::{Protocol, Secret};

/// What an Axis camera said about itself without a login.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetworkIdentity {
    /// The product name, such as `Q1656`.
    pub model: String,
    /// The serial number.
    pub serial: String,
    /// The firmware version.
    pub firmware: String,
    /// The product type, such as `Box Camera`.
    pub product_type: String,
}

/// Whether the scan signed in to a camera. No password is in any of these.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "state")]
pub enum NetworkSignIn {
    /// No login was given, or none had a user name.
    NotTried,
    /// A login was accepted.
    SignedIn {
        /// Which of the scan's logins, by position in the `scan.logins` setting.
        login_index: u32,
        /// The architecture, such as `aarch64`; empty if the camera did not say.
        architecture: String,
        /// The system on chip; empty if the camera did not say.
        soc: String,
    },
    /// Every login was turned away.
    Refused,
    /// Signing in did not work.
    Failed,
}

/// An Axis camera the network scan found. Only the owner of a backend with the files grant sees these.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetworkRow {
    /// Its IPv4 address.
    pub address: String,
    /// The web protocol that answered.
    pub scheme: Protocol,
    /// The web port that answered.
    pub port: u16,
    /// What it said about itself.
    pub identity: NetworkIdentity,
    /// How long it has been up, in seconds, if it said.
    #[ts(type = "number | null")]
    pub uptime_s: Option<u64>,
    /// The outcome of signing in.
    pub sign_in: NetworkSignIn,
}

/// A stream size a camera offers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LiveResolution {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
}

/// The stream sizes one camera head lists of its own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LiveHeadResolutions {
    /// The video channel, from 1.
    pub head: u16,
    /// The sizes, in the camera's order; none when the head's list holds no valid size.
    pub resolutions: Vec<LiveResolution>,
}

/// The stream sizes of every head of a camera, the answer of the resolutions route. A head takes its own list when
/// `heads` has one and the camera-wide `common` list otherwise.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LiveResolutions {
    /// Whether the camera listed any image parameter. An answer without one is worth asking for again.
    pub listed: bool,
    /// The camera-wide sizes, in the camera's order.
    pub common: Vec<LiveResolution>,
    /// The heads with a list of their own.
    pub heads: Vec<LiveHeadResolutions>,
}

/// A physical lens, independent of the viewer's digital zoom.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct LiveLens {
    /// Device-assigned optics identifier, not a head number.
    pub id: String,
    /// Operations the lens reports.
    pub capabilities: Vec<String>,
    /// Upper zoom limit, when motorized.
    pub max_magnification: Option<f64>,
    /// Current optical zoom factor.
    pub magnification: Option<f64>,
    /// Current normalized focus position.
    pub focus_position: Option<f64>,
    /// Whether the zoom motor is running.
    pub zoom_moving: bool,
    /// Whether the focus motor is running.
    pub focus_moving: bool,
}

/// A single physical operation, never persisted or replayed on reconnect.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum LensAction {
    /// Absolute optical magnification.
    Zoom(f64),
    /// Normalized manual position.
    Focus(f64),
    /// Ask the camera to focus once.
    Autofocus,
    /// Reset focus only.
    ResetFocus,
}

/// Owner request to adjust one physical lens.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct LensRequest {
    /// The connection inspected in the live form.
    pub connection: LiveConnection,
    /// Identifier reported by the camera.
    pub id: String,
    /// The explicit operation to perform.
    pub action: LensAction,
}

/// All lenses on the queried camera.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct LiveOptics {
    /// Lenses in camera order.
    pub lenses: Vec<LiveLens>,
}

/// A line of the owner-only camera inspector stream. Every status invalidates prior properties.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CameraProperty {
    /// Listening for initial values on a fresh subscription.
    Listening,
    /// A disconnect or dropped notification invalidated the displayed values.
    Interrupted {
        /// Reason for the interruption.
        reason: LiveReason,
    },
    /// No further updates will arrive.
    Failed {
        /// Reason for the refusal.
        reason: LiveReason,
    },
    /// One Image Health condition.
    Health {
        /// Individual condition, excluding the aggregate topic.
        condition: String,
        /// Unknown when the camera did not report a valid flag.
        active: Option<bool>,
    },
    /// An audio input's upper threshold state.
    Sound {
        /// Camera audio source.
        input: String,
        /// Above the upper threshold, when known.
        detected: Option<bool>,
        /// Threshold while active, peak on returning below it.
        level: Option<f64>,
    },
}

/// The analytics data sources a camera publishes, the answer of the sources route.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LiveSources {
    /// The sources' keys, such as `com.axis.scene.frame.v1#1`.
    pub sources: Vec<String>,
}

/// The camera a question is about. Anything left out takes the configured default, and text may be a `$NAME`
/// reference, which expands under the same rule as the references of a stream.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(optional_fields)]
pub struct LiveConnection {
    /// The camera host or a `$NAME` reference.
    pub host: Option<String>,
    /// The camera user or a reference.
    pub username: Option<String>,
    /// The camera password or a reference.
    pub password: Option<Secret>,
    /// The web interface's protocol.
    pub protocol: Option<Protocol>,
    /// The web interface's port, 0 to 65535; 0 or absent is the standard one.
    #[ts(type = "number", optional)]
    pub port: Option<i64>,
    /// The video channel, from 1.
    #[ts(type = "number", optional)]
    pub head: Option<i64>,
    /// A live stream this connection is another of. The backend fills a blank user and password from that stream's
    /// saved login, as it does when the stream is added (see `workspace::intake::NewLive::like`), so the question
    /// authenticates as the stream will and no literal password reaches the client.
    #[ts(type = "string", optional)]
    pub like: Option<ItemId>,
}

/// The body of `POST /api/live/resolutions`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResolutionsRequest {
    /// The camera and head to ask.
    #[serde(default)]
    pub connection: LiveConnection,
}

/// What kind of overlay the sources are for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SourcesOverlay {
    /// The analytics data sources the camera can publish over MQTT.
    Mqtt,
    /// The topics of the camera's DataHub.
    DataHub,
}

/// The body of `POST /api/live/sources`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SourcesRequest {
    /// The camera to ask.
    #[serde(default)]
    pub connection: LiveConnection,
    /// Which list to return.
    pub overlay: SourcesOverlay,
}

/// The DataHub topics a camera offers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LiveTopics {
    /// The topics' names.
    pub topics: Vec<String>,
}

/// The answer of `POST /api/live/sources`: the list the request's overlay asked for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "overlay", rename_all = "lowercase")]
pub enum SourcesAnswer {
    /// The MQTT analytics data sources.
    Mqtt(LiveSources),
    /// The DataHub topics.
    DataHub(LiveTopics),
}

/// The body of `POST /api/network/scan`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(optional_fields)]
pub struct ScanRequestWire {
    /// The addresses and ranges to scan, such as `192.168.1.0/24`. Blank is the local network; absent is the
    /// `scan.range` setting.
    pub range: Option<String>,
    /// Whether to sign in to the cameras found, for this scan only; absent is the `scan.sign_in` setting.
    pub sign_in: Option<bool>,
}

/// The answer of `POST /api/network/scan`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ScanStarted {
    /// The number of the scan started; the `scan` of its snapshots, and of every later scan's.
    #[ts(type = "number")]
    pub scan: u64,
}

/// The cameras the scan has found so far; one line of the `GET /api/network` stream.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetworkSnapshot {
    /// Counts the scans started; rows of an older scan are never shown with a newer number.
    #[ts(type = "number")]
    pub scan: u64,
    /// Whether the scan is still running.
    pub scanning: bool,
    /// The cameras, by address.
    pub rows: Vec<NetworkRow>,
    /// Why the scan stopped before it was over, with the cameras found until then in `rows`; `null` when it ended as
    /// it should or was stopped. Free text for whoever may watch scans.
    pub failure: Option<String>,
}
