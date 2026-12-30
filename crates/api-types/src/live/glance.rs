//! What the references in the Add Live Stream form show. No password is in any of these.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The body of `POST /api/live/expansions`: the host texts of the Add Live Stream form as typed (blank takes the
/// configured default, whose references are the ones answered).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(optional_fields)]
pub struct ExpansionsRequest {
    /// The camera host.
    pub host: Option<String>,
    /// The MQTT broker host.
    pub broker_host: Option<String>,
}

/// What the references of the default connection texts show. A field is `null` unless its default is a `$NAME`
/// reference; a variable that is not set is an empty text, and a password only says whether it is set.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LiveExpansions {
    /// The camera host: the typed one when it is a reference, else the default.
    pub host: Option<String>,
    /// The default camera user.
    pub username: Option<String>,
    /// Whether the default camera password is set.
    pub password_set: Option<bool>,
    /// The MQTT broker host: the typed one when it is a reference, else the default.
    pub broker_host: Option<String>,
    /// The default broker user.
    pub broker_user: Option<String>,
    /// Whether the default broker password is set.
    pub broker_pass_set: Option<bool>,
}
