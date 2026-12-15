//! The request to add or edit a live stream, as the user entered it and as a client is sent it again.

use super::live_overlay::{NewDataHub, NewLiveOverlay, NewMqtt};
use crate::{
    credentials::Secret,
    live::{LiveRecipe, Protocol, RtspRoute, StreamUrl},
};
use foundation::ItemId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// What the user entered to add a live stream. Text that is absent or blank takes its configured default; numbers are
/// checked against their range by the intake, so its message names the field.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(optional_fields, rename = "NewLiveWire")]
pub struct NewLive {
    /// The name; the host when empty. The caller gives it with [`with_label`](super::with_label); the intake leaves
    /// the item unnamed.
    pub label: Option<String>,
    /// The camera host or a `$NAME` reference.
    pub host: Option<String>,
    /// The camera user or a reference.
    pub username: Option<String>,
    /// The camera password or a reference.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<Secret>,
    /// The web interface's protocol.
    pub protocol: Option<Protocol>,
    /// The web interface's port, 0 to 65535; 0 or absent is the standard one.
    #[ts(type = "number", optional)]
    pub port: Option<i64>,
    /// The video channel, from 1.
    #[ts(type = "number", optional)]
    pub head: Option<i64>,
    /// The RTSP port, 1 to 65535.
    #[ts(type = "number", optional)]
    pub rtsp_port: Option<i64>,
    /// Which door of the camera the stream comes through; absent is the configured one.
    pub rtsp_route: Option<RtspRoute>,
    /// The resolution such as `1280x720`; blank is the camera's own.
    pub resolution: Option<String>,
    /// A stream URL to use instead of the one made from the host, as typed (a login in it included). A saved URL is
    /// sent without its login's password, and one sent back that way keeps the saved password.
    #[ts(type = "string", optional)]
    pub url: Option<StreamUrl>,
    /// The overlay; absent is the configured one for a new stream and the saved one for an edit.
    pub overlay: Option<NewLiveOverlay>,
    /// Additional overlays attached to the same live stream (for example an object snapshot topic).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_overlays: Option<Vec<NewLiveOverlay>>,
    /// What the form holds for MQTT while another overlay mode is chosen, kept with the stream. Absent parts, and all
    /// of it when absent, take the defaults.
    pub kept_mqtt: Option<NewMqtt>,
    /// What the form holds for DataHub while another overlay mode is chosen, kept with the stream.
    pub kept_datahub: Option<NewDataHub>,
    /// The address of a camera the network scan signed in to. The backend then takes the host, protocol, port and
    /// login from the scan, so the login never reaches the client, and the fields above fill in the rest. Only the
    /// session's owner may add such a stream. Never part of a stored recipe; the intake does not read it.
    pub found: Option<String>,
    /// A live stream this one is another of. The backend fills a blank user and password from that stream's saved
    /// login, so a literal password never reaches the client, and only while the host, protocol and port are the
    /// same as that stream's and the seat is the session's owner. Never part of a stored recipe; the intake does not
    /// read it.
    #[ts(type = "string", optional)]
    pub like: Option<ItemId>,
}

/// The request that would make `recipe` again, for a client that may know the host. Text is as stored, so a `$NAME`
/// reference stays one; a literal password, and the password of the stream URL's login, are left out. The label is
/// not part of a recipe and stays unset.
impl From<&LiveRecipe> for NewLive {
    fn from(recipe: &LiveRecipe) -> Self {
        let LiveRecipe {
            host,
            username,
            password,
            protocol,
            port,
            head,
            rtsp_port,
            rtsp_route,
            resolution,
            url,
            overlay,
            extra_overlays,
            kept,
        } = recipe;
        Self {
            label: None,
            host: Some(host.clone()),
            username: Some(username.clone()),
            password: password.shareable(),
            protocol: Some(*protocol),
            port: Some(i64::from(*port)),
            head: Some(i64::from(*head)),
            rtsp_port: Some(i64::from(*rtsp_port)),
            rtsp_route: Some(*rtsp_route),
            resolution: resolution.clone(),
            url: url.as_ref().map(StreamUrl::without_password),
            overlay: Some(overlay.into()),
            extra_overlays: (!extra_overlays.is_empty())
                .then(|| extra_overlays.iter().map(Into::into).collect()),
            kept_mqtt: kept.mqtt.as_ref().map(Into::into),
            kept_datahub: kept.datahub.as_ref().map(Into::into),
            found: None,
            like: None,
        }
    }
}

impl NewLive {
    /// For an edit of the stream `saved`: what the request leaves out (the overlay, the settings of the modes not
    /// chosen) is what `saved` holds. A literal password is not sent, as in any recipe request; the intake restores it.
    pub fn keep_unsent(&mut self, saved: &LiveRecipe) {
        if self.overlay.is_none() {
            self.overlay = Some((&saved.overlay).into());
        }
        if self.kept_mqtt.is_none() {
            self.kept_mqtt = saved.kept.mqtt.as_ref().map(Into::into);
        }
        if self.kept_datahub.is_none() {
            self.kept_datahub = saved.kept.datahub.as_ref().map(Into::into);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::{LiveOverlay, MqttSettings};

    /// Spellings of one URL whose password a plain text search of the URL would not find.
    const SPELLINGS: [&str; 5] = [
        "http://root:SECRET@cam/s",
        "http:root:SECRET@cam/s",
        "http:////root:SECRET@cam/s",
        "HTTP://root:SECRET@CAM:80/s",
        "rtsp://root:SE%43RET@cam/s",
    ];

    fn recipe(url: &str) -> LiveRecipe {
        LiveRecipe {
            host: "cam".into(),
            username: String::new(),
            password: Secret::new(""),
            protocol: Protocol::Https,
            port: 0,
            head: 1,
            rtsp_port: 554,
            rtsp_route: RtspRoute::Direct,
            resolution: None,
            url: Some(url.into()),
            overlay: LiveOverlay::None,
            extra_overlays: Vec::new(),
            kept: Default::default(),
        }
    }

    #[test]
    fn a_hostless_or_opaque_url_goes_to_a_client_as_a_placeholder() {
        for url in [
            "rtsp:////root:SECRET@cam/s",
            "rtsp:root:SECRET@cam",
            "rtsp://:SECRET@/s",
        ] {
            let wire = NewLive::from(&recipe(url));
            assert_eq!(wire.url.as_deref(), Some("(unusable URL)"), "{url}");
            assert!(!format!("{wire:?}{wire:#?}").contains("SECRET"), "{url}");
        }
    }

    #[test]
    fn the_request_a_recipe_makes_again_carries_its_urls_user_but_never_its_password() {
        for url in SPELLINGS {
            let wire = NewLive::from(&recipe(url));
            let sent = wire.url.as_deref().unwrap();
            assert!(sent.contains("root@cam"), "{url} -> {sent}");
            for text in [
                serde_json::to_string(&wire).unwrap(),
                format!("{wire:?}"),
                format!("{wire:#?}"),
            ] {
                assert!(!text.to_uppercase().contains("SECRET"), "{url}: {text}");
            }
        }
    }

    #[test]
    fn a_literal_password_never_serializes_but_a_reference_or_an_empty_one_does() {
        let mut stored = recipe("rtsp://cam/s");
        stored.password = Secret::new("SECRET");
        stored.overlay = LiveOverlay::Mqtt {
            handler: "adf".into(),
            broker_host: "broker".into(),
            broker_port: 1883,
            broker_user: "u".into(),
            broker_pass: Secret::new("$BROKER"),
            source_key: "s".into(),
        };
        stored.kept.mqtt = Some(MqttSettings {
            broker_host: "broker".into(),
            broker_port: 1883,
            broker_user: "u".into(),
            broker_pass: Secret::new(""),
            source_key: "s".into(),
        });
        let sent = serde_json::to_value(NewLive::from(&stored)).unwrap();
        assert!(sent.get("password").is_none(), "{sent}");
        assert_eq!(sent["overlay"]["broker_pass"], "$BROKER");
        assert_eq!(sent["kept_mqtt"]["broker_pass"], "");
        let leaked = NewLive {
            password: Some(Secret::new("SECRET")),
            ..NewLive::default()
        };
        assert!(serde_json::to_string(&leaked).is_err());
    }
}
