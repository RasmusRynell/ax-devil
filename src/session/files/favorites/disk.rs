//! The launch in a version 1 favorite. Resolve neither defaults nor plugins while opening the list.
//! In particular an omitted camera setting must still take its default on the day the favorite runs.

use super::{Favorite, FavoriteLaunch, ItemRecipe, Settings, check_live, invalid};
use handler_api::id;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    io,
    path::PathBuf,
};
use workspace::{
    Protocol, RtspRoute, Secret, StreamUrl,
    intake::{NewDataHub, NewLive, NewLiveOverlay, NewMqtt, NewOverlay},
};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Saved {
    pub(super) id: String,
    name: String,
    launch: Launch,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Launch {
    Video {
        path: String,
        overlays: Vec<Layer>,
    },
    Playlist {
        resolver: String,
        settings: Settings,
    },
    Live(Box<Camera>),
    Plugin {
        command: String,
        lanes: BTreeMap<String, String>,
        options: Settings,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Layer {
    path: PathBuf,
    slot: Option<String>,
    label: Option<String>,
    decoder: Option<String>,
    options: Settings,
}

fn qualify(name: String) -> String {
    id::qualified(&name).into_owned()
}

fn registered(name: String) -> String {
    id::registered(&name).to_owned()
}

impl From<Favorite> for Saved {
    fn from(favorite: Favorite) -> Self {
        let launch = match favorite.launch {
            FavoriteLaunch::Item { recipe } => match recipe {
                ItemRecipe::Video { path, overlays, .. } => Launch::Video {
                    path,
                    overlays: overlays
                        .into_iter()
                        .map(|layer| Layer {
                            path: layer.path,
                            slot: layer.slot,
                            label: layer.label,
                            decoder: layer.handler.map(qualify),
                            options: layer.options,
                        })
                        .collect(),
                },
                ItemRecipe::Playlist {
                    resolver, settings, ..
                } => Launch::Playlist {
                    resolver: qualify(resolver),
                    settings,
                },
                ItemRecipe::Live(live) => Launch::Live(Box::new((*live).into())),
            },
            FavoriteLaunch::Plugin {
                command,
                lanes,
                options,
            } => Launch::Plugin {
                command,
                lanes,
                options,
            },
        };
        Self {
            id: favorite.id,
            name: favorite.name,
            launch,
        }
    }
}

pub(super) fn validate(list: &[Saved]) -> io::Result<()> {
    let mut ids = HashSet::new();
    for saved in list {
        if saved.id.is_empty() || saved.name.trim().is_empty() || !ids.insert(&saved.id) {
            return Err(invalid("Invalid favorite name or duplicate id."));
        }
        if let Launch::Live(camera) = &saved.launch {
            check_live(&NewLive::from((**camera).clone()))?;
        }
    }
    Ok(())
}

impl From<Saved> for Favorite {
    fn from(saved: Saved) -> Self {
        let label = Some(saved.name.clone());
        let launch = match saved.launch {
            Launch::Video { path, overlays } => FavoriteLaunch::Item {
                recipe: ItemRecipe::Video {
                    label,
                    path,
                    overlays: overlays
                        .into_iter()
                        .map(|layer| NewOverlay {
                            path: layer.path,
                            slot: layer.slot,
                            label: layer.label,
                            handler: layer.decoder.map(registered),
                            options: layer.options,
                        })
                        .collect(),
                },
            },
            Launch::Playlist { resolver, settings } => FavoriteLaunch::Item {
                recipe: ItemRecipe::Playlist {
                    label,
                    resolver: registered(resolver),
                    settings,
                },
            },
            Launch::Live(camera) => FavoriteLaunch::Item {
                recipe: ItemRecipe::Live(Box::new(NewLive {
                    label,
                    ..(*camera).into()
                })),
            },
            Launch::Plugin {
                command,
                lanes,
                options,
            } => FavoriteLaunch::Plugin {
                command,
                lanes,
                options,
            },
        };
        Self {
            id: saved.id,
            name: saved.name,
            launch,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Camera {
    host: Option<String>,
    username: Option<String>,
    password: Option<Secret>,
    protocol: Option<Protocol>,
    port: Option<i64>,
    head: Option<i64>,
    rtsp_port: Option<i64>,
    rtsp_route: Option<RtspRoute>,
    resolution: Option<String>,
    url: Option<StreamUrl>,
    overlay: Option<Overlay>,
    extra_overlays: Option<Vec<Overlay>>,
    kept_mqtt: Option<Broker>,
    kept_datahub: Option<Topic>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum Overlay {
    None,
    Rtsp {
        handler: Option<String>,
    },
    Mqtt {
        handler: Option<String>,
        broker: Broker,
    },
    DataHub {
        handler: Option<String>,
        topic: Topic,
    },
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Broker {
    host: Option<String>,
    port: Option<i64>,
    user: Option<String>,
    password: Option<Secret>,
    source_key: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Topic {
    topic: Option<String>,
    channel: Option<i64>,
}

impl From<NewLive> for Camera {
    fn from(live: NewLive) -> Self {
        Self {
            host: live.host,
            username: live.username,
            password: live.password,
            protocol: live.protocol,
            port: live.port,
            head: live.head,
            rtsp_port: live.rtsp_port,
            rtsp_route: live.rtsp_route,
            resolution: live.resolution,
            url: live.url,
            overlay: live.overlay.map(Into::into),
            extra_overlays: live
                .extra_overlays
                .map(|more| more.into_iter().map(Into::into).collect()),
            kept_mqtt: live.kept_mqtt.map(Into::into),
            kept_datahub: live.kept_datahub.map(Into::into),
        }
    }
}

impl From<Camera> for NewLive {
    fn from(live: Camera) -> Self {
        Self {
            host: live.host,
            username: live.username,
            password: live.password,
            protocol: live.protocol,
            port: live.port,
            head: live.head,
            rtsp_port: live.rtsp_port,
            rtsp_route: live.rtsp_route,
            resolution: live.resolution,
            url: live.url,
            overlay: live.overlay.map(Into::into),
            extra_overlays: live
                .extra_overlays
                .map(|more| more.into_iter().map(Into::into).collect()),
            kept_mqtt: live.kept_mqtt.map(Into::into),
            kept_datahub: live.kept_datahub.map(Into::into),
            ..Self::default()
        }
    }
}

impl From<NewLiveOverlay> for Overlay {
    fn from(value: NewLiveOverlay) -> Self {
        match value {
            NewLiveOverlay::None => Self::None,
            NewLiveOverlay::Rtsp { handler } => Self::Rtsp {
                handler: handler.map(qualify),
            },
            NewLiveOverlay::Mqtt { handler, broker } => Self::Mqtt {
                handler: handler.map(qualify),
                broker: broker.into(),
            },
            NewLiveOverlay::DataHub { handler, datahub } => Self::DataHub {
                handler: handler.map(qualify),
                topic: datahub.into(),
            },
        }
    }
}

impl From<Overlay> for NewLiveOverlay {
    fn from(value: Overlay) -> Self {
        match value {
            Overlay::None => Self::None,
            Overlay::Rtsp { handler } => Self::Rtsp {
                handler: handler.map(registered),
            },
            Overlay::Mqtt { handler, broker } => Self::Mqtt {
                handler: handler.map(registered),
                broker: broker.into(),
            },
            Overlay::DataHub { handler, topic } => Self::DataHub {
                handler: handler.map(registered),
                datahub: topic.into(),
            },
        }
    }
}

impl From<NewMqtt> for Broker {
    fn from(broker: NewMqtt) -> Self {
        Self {
            host: broker.broker_host,
            port: broker.broker_port,
            user: broker.broker_user,
            password: broker.broker_pass,
            source_key: broker.source_key,
        }
    }
}

impl From<Broker> for NewMqtt {
    fn from(broker: Broker) -> Self {
        Self {
            broker_host: broker.host,
            broker_port: broker.port,
            broker_user: broker.user,
            broker_pass: broker.password,
            source_key: broker.source_key,
        }
    }
}

impl From<NewDataHub> for Topic {
    fn from(value: NewDataHub) -> Self {
        Self {
            topic: value.topic,
            channel: value.channel,
        }
    }
}

impl From<Topic> for NewDataHub {
    fn from(value: Topic) -> Self {
        Self {
            topic: value.topic,
            channel: value.channel,
        }
    }
}
