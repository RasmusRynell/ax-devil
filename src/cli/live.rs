//! The flags of `live`. Each flag overrides the stream setting it names; the intake builds the item and fills the rest
//! from the settings.

use clap::{Args, ValueEnum};
use workspace::{
    LiveMode, Protocol, RtspRoute, Secret,
    intake::{LiveDefaults, NewDataHub, NewLive, NewLiveOverlay, NewMqtt},
};

/// The overlay a `live` command asks for; `websocket` is the DataHub overlay.
#[derive(Clone, Copy, ValueEnum)]
pub(super) enum LiveOverlayArg {
    None,
    Rtsp,
    Mqtt,
    Websocket,
}

/// The protocol the device API is reached by.
#[derive(Clone, Copy, ValueEnum)]
pub(super) enum LiveProtocolArg {
    Https,
    Http,
}

/// How the client reaches the camera's RTSP stream.
#[derive(Clone, Copy, ValueEnum)]
pub(super) enum LiveRouteArg {
    Direct,
    #[value(name = "web_api")]
    WebApi,
}

/// The flags of `live`.
#[derive(Args)]
pub(super) struct LiveArgs {
    /// The device host.
    #[arg(long, value_name = "HOST")]
    host: Option<String>,
    /// The device username.
    #[arg(long, value_name = "USERNAME")]
    username: Option<String>,
    /// The device password.
    #[arg(long, value_name = "PASSWORD")]
    password: Option<String>,
    /// The camera head number.
    #[arg(long, value_name = "NUMBER")]
    camera_head: Option<i64>,
    /// The video resolution, such as 1280x720 (default: camera default).
    #[arg(long, value_name = "WIDTHxHEIGHT")]
    resolution: Option<String>,
    /// The overlay; `websocket` is a DataHub topic.
    #[arg(long, value_name = "OVERLAY")]
    overlay: Option<LiveOverlayArg>,
    /// The decoder of the overlay.
    #[arg(long, value_name = "HANDLER")]
    handler_type: Option<String>,
    /// The MQTT broker host.
    #[arg(long, value_name = "HOST")]
    mqtt_host: Option<String>,
    /// The MQTT broker port.
    #[arg(long, value_name = "PORT")]
    mqtt_port: Option<i64>,
    /// The MQTT broker username.
    #[arg(long, value_name = "USERNAME")]
    mqtt_username: Option<String>,
    /// The MQTT broker password.
    #[arg(long, value_name = "PASSWORD")]
    mqtt_password: Option<String>,
    /// The analytics data source of the MQTT overlay.
    #[arg(long, value_name = "KEY")]
    data_source: Option<String>,
    /// The protocol of the device API.
    #[arg(long, value_name = "PROTOCOL", ignore_case = true)]
    device_api_protocol: Option<LiveProtocolArg>,
    /// Whether the stream comes through the camera's RTSP port or its web API (for a network that blocks the port).
    #[arg(long, value_name = "ROUTE", ignore_case = true)]
    rtsp_route: Option<LiveRouteArg>,
    /// The DataHub WebSocket topic.
    #[arg(long, value_name = "TOPIC")]
    topic: Option<String>,
    /// The DataHub topic instance ID.
    #[arg(long, value_name = "ID")]
    channel_id: Option<i64>,
    /// Additional DataHub overlay topic (`TOPIC`, `TOPIC:CHANNEL`, or `TOPIC:CHANNEL:HANDLER`), repeatable.
    #[arg(long = "extra-datahub", value_name = "SPEC", value_parser = parse_extra_datahub)]
    extra_datahub: Vec<NewLiveOverlay>,
}

impl LiveArgs {
    pub(super) fn resolve_handlers(&mut self, names: &super::names::Names) -> Result<(), String> {
        if let Some(handler) = &mut self.handler_type {
            *handler = names.resolve(handler)?;
        }
        for extra in &mut self.extra_datahub {
            if let NewLiveOverlay::DataHub {
                handler: Some(handler),
                ..
            } = extra
            {
                *handler = names.resolve(handler)?;
            }
        }
        Ok(())
    }

    /// The stream these flags ask for. The overlay is the one `--overlay` names, else the one the settings name, and
    /// the overlay flags that apply to it are the ones given; the rest of the item comes from `defaults`.
    pub(super) fn into_new_live(self, defaults: &LiveDefaults) -> NewLive {
        let mode = self.overlay.map_or(defaults.overlay, mode_of);
        let overlay = match mode {
            LiveMode::None => NewLiveOverlay::None,
            LiveMode::Rtsp => NewLiveOverlay::Rtsp {
                handler: self.handler_type,
            },
            LiveMode::Mqtt => NewLiveOverlay::Mqtt {
                handler: self.handler_type,
                broker: NewMqtt {
                    broker_host: self.mqtt_host,
                    broker_port: self.mqtt_port,
                    broker_user: self.mqtt_username,
                    broker_pass: self.mqtt_password.map(Secret::new),
                    source_key: self.data_source,
                },
            },
            LiveMode::DataHub => NewLiveOverlay::DataHub {
                handler: self.handler_type,
                datahub: NewDataHub {
                    topic: self.topic,
                    channel: self.channel_id,
                },
            },
        };
        let extra_overlays = (!self.extra_datahub.is_empty()).then_some(self.extra_datahub);
        NewLive {
            host: self.host,
            username: self.username,
            password: self.password.map(Secret::new),
            protocol: self.device_api_protocol.map(|protocol| match protocol {
                LiveProtocolArg::Https => Protocol::Https,
                LiveProtocolArg::Http => Protocol::Http,
            }),
            head: self.camera_head,
            rtsp_route: self.rtsp_route.map(|route| match route {
                LiveRouteArg::Direct => RtspRoute::Direct,
                LiveRouteArg::WebApi => RtspRoute::WebApi,
            }),
            resolution: self.resolution,
            overlay: Some(overlay),
            extra_overlays,
            ..NewLive::default()
        }
    }
}

/// Parses `TOPIC`, `TOPIC:CHANNEL`, or `TOPIC:CHANNEL:HANDLER` into a DataHub overlay.
/// When `HANDLER` is omitted, intake resolves it from the decoders' declared `topics` (or the default handler).
fn parse_extra_datahub(spec: &str) -> Result<NewLiveOverlay, String> {
    let mut parts = spec.splitn(3, ':');
    let topic = parts.next().unwrap_or_default().trim().to_owned();
    if topic.is_empty() {
        return Err("--extra-datahub requires a non-empty TOPIC".to_owned());
    }
    let channel = match parts.next().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(raw.parse::<i64>().map_err(|_| {
            format!("--extra-datahub channel '{raw}' must be an integer (expected TOPIC[:CHANNEL[:HANDLER]])")
        })?),
        None => Some(1),
    };
    let handler = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Ok(NewLiveOverlay::DataHub {
        handler,
        datahub: NewDataHub {
            topic: Some(topic),
            channel,
        },
    })
}

/// The overlay mode a `--overlay` value names.
fn mode_of(overlay: LiveOverlayArg) -> LiveMode {
    match overlay {
        LiveOverlayArg::None => LiveMode::None,
        LiveOverlayArg::Rtsp => LiveMode::Rtsp,
        LiveOverlayArg::Mqtt => LiveMode::Mqtt,
        LiveOverlayArg::Websocket => LiveMode::DataHub,
    }
}
