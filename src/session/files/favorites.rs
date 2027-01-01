//! Named launches belong to the owner. Only explicit changes write them; saving never resolves an item or runs a plugin.

use super::WorkspaceFiles;
use crate::plugins::Plugins;
use api_types::{
    Audience,
    handlers::PluginStatus,
    workspace::{Favorite, FavoriteChange, FavoriteLaunch, ItemRecipe},
};
use foundation::{ItemId, UserError, is_plain_host, login, read_url};
use handler_api::{Form, Settings};
use std::{collections::BTreeMap, io, path::Path, sync::Arc};
use workspace::intake::{self, LiveDefaults, NewLive, NewLiveOverlay};

mod disk;
#[cfg(test)]
mod tests;

fn invalid(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, reason.to_owned())
}

fn refused(error: UserError) -> io::Error {
    invalid(&error.reason)
}

fn check_live(new: &NewLive) -> io::Result<()> {
    if new.found.is_some() || new.like.is_some() {
        return Err(invalid(
            "A favorite cannot use a scan or another stream's login.",
        ));
    }
    let reference_or_blank = |text: &str| text.is_empty() || settings::reference(text).is_some();
    let safe_host = |host: &str| reference_or_blank(host.trim()) || is_plain_host(host);
    let safe_password = |pass: &workspace::Secret| pass.is_empty() || pass.as_reference().is_some();
    let mut brokers = new
        .overlay
        .iter()
        .chain(new.extra_overlays.iter().flatten())
        .filter_map(|overlay| match overlay {
            NewLiveOverlay::Mqtt { broker, .. } => Some(broker),
            _ => None,
        })
        .chain(&new.kept_mqtt);
    let camera_safe = new.host.as_deref().is_none_or(safe_host)
        && new.username.as_deref().is_none_or(reference_or_blank)
        && new.password.as_ref().is_none_or(safe_password)
        && new.url.as_deref().is_none_or(|url| {
            url.trim().is_empty() || read_url(url).is_ok_and(|parsed| login(&parsed).is_none())
        });
    let brokers_safe = brokers.all(|broker| {
        broker.broker_host.as_deref().is_none_or(safe_host)
            && broker.broker_user.as_deref().is_none_or(reference_or_blank)
            && broker.broker_pass.as_ref().is_none_or(safe_password)
    });
    if !camera_safe || !brokers_safe {
        return Err(invalid(
            "Use plain hosts, a stream URL without a login, and defaults or $NAME references for usernames and passwords.",
        ));
    }
    Ok(())
}

fn normalize(
    name: &str,
    recipe: ItemRecipe,
    plugins: &Plugins,
    defaults: &LiveDefaults,
) -> io::Result<ItemRecipe> {
    let handlers = plugins.handlers();
    let item = match recipe {
        ItemRecipe::Video { path, overlays, .. } => {
            if path.trim().is_empty() {
                return Err(invalid("Choose a video file."));
            }
            intake::video(Path::new(&path), &overlays, &handlers)
        }
        ItemRecipe::Playlist {
            resolver, settings, ..
        } => intake::playlist(&resolver, settings, &handlers),
        ItemRecipe::Live(mut new) => {
            check_live(&new)?;
            // Validate with today's defaults but store only what was entered, never a configured login.
            intake::live((*new).clone(), defaults, &handlers).map_err(refused)?;
            new.label = Some(name.to_owned());
            return Ok(ItemRecipe::Live(new));
        }
    }
    .map_err(refused)?;
    crate::session::project::item_recipe(name, &item.recipe.source, Audience::HOST)
        .ok_or_else(|| invalid("Cannot save this item."))
}

fn check_plugin(
    plugins: &Plugins,
    command: &str,
    lanes: &BTreeMap<String, String>,
    options: &mut Settings,
) -> io::Result<()> {
    let info = plugins.info();
    let mut runtime = false;
    if lanes.values().any(|slot| slot.trim().is_empty()) {
        return Err(invalid("Choose a lane for each plugin input."));
    }
    for plugin in &info.plugins {
        let PluginStatus::Loaded {
            id,
            frontend,
            commands,
            readers,
            ..
        } = &plugin.status
        else {
            continue;
        };
        // Runtime commands are registered only in the frontend. Their only possible input is a lane slot.
        runtime |= frontend.is_some()
            && command
                .strip_prefix(&format!("{id}."))
                .is_some_and(|action| !action.trim().is_empty());
        let Some(action) = commands.iter().find(|action| action.id == command) else {
            continue;
        };
        let reader = readers
            .iter()
            .find(|reader| reader.id == action.runs)
            .ok_or_else(|| invalid("This plugin action is unavailable."))?;
        if lanes.len() != reader.lanes.len()
            || !reader.lanes.iter().all(|(key, _)| lanes.contains_key(key))
        {
            return Err(invalid("Choose a lane for each plugin input."));
        }
        let form = Form {
            fields: reader.options.clone(),
        };
        let values = form.validate(options).map_err(refused)?;
        if !values.unknown_keys().is_empty() {
            return Err(invalid("Unknown plugin option."));
        }
        workspace::absolute_paths(&form, options, &plugins.handlers());
        return Ok(());
    }
    if runtime && options.is_empty() && lanes.keys().all(|key| key == "slot") {
        return Ok(());
    }
    Err(invalid("Choose an available plugin action."))
}

fn favorite(
    id: String,
    name: &str,
    launch: FavoriteLaunch,
    plugins: &Plugins,
    defaults: &LiveDefaults,
) -> io::Result<Favorite> {
    let name = name.trim();
    if name.is_empty() {
        return Err(invalid("Enter a favorite name."));
    }
    let launch = match launch {
        FavoriteLaunch::Item { recipe } => FavoriteLaunch::Item {
            recipe: normalize(name, recipe, plugins, defaults)?,
        },
        FavoriteLaunch::Plugin {
            command,
            lanes,
            mut options,
        } => {
            check_plugin(plugins, &command, &lanes, &mut options)?;
            FavoriteLaunch::Plugin {
                command,
                lanes,
                options,
            }
        }
    };
    Ok(Favorite {
        id,
        name: name.to_owned(),
        launch,
    })
}

impl WorkspaceFiles {
    pub(crate) async fn favorites(&self) -> io::Result<Vec<Favorite>> {
        let Some(storage) = self.storage.clone() else {
            return Ok(Vec::new());
        };
        tokio::task::spawn_blocking(move || {
            let saved = storage.recents.favorites::<disk::Saved>()?;
            disk::validate(&saved)?;
            Ok(saved.into_iter().map(Favorite::from).collect())
        })
        .await?
    }

    pub(crate) async fn change_favorites(
        &self,
        change: FavoriteChange,
        plugins: Arc<Plugins>,
        defaults: LiveDefaults,
    ) -> io::Result<Vec<Favorite>> {
        let storage = self
            .storage
            .clone()
            .ok_or_else(|| io::Error::other("Favorites storage is unavailable."))?;
        let revisions = self.recents.clone();
        tokio::task::spawn_blocking(move || {
            let list = storage
                .recents
                .update_favorites(|list: &mut Vec<disk::Saved>| {
                    // Refuse to rewrite a file containing an unsafe or ambiguous launch.
                    disk::validate(list)?;
                    let index = |id: &str| {
                        list.iter()
                            .position(|item| item.id == id)
                            .ok_or_else(|| invalid("This favorite no longer exists."))
                    };
                    match change {
                        FavoriteChange::Create { name, launch } => {
                            list.push(
                                favorite(
                                    ItemId::generate().to_string(),
                                    &name,
                                    launch,
                                    &plugins,
                                    &defaults,
                                )?
                                .into(),
                            );
                        }
                        FavoriteChange::Edit { id, name, launch } => {
                            let at = index(&id)?;
                            list[at] = favorite(id, &name, launch, &plugins, &defaults)?.into();
                        }
                        FavoriteChange::Remove { id } => {
                            list.remove(index(&id)?);
                        }
                    }
                    Ok(())
                })?;
            revisions.send_modify(|revision| *revision += 1);
            Ok(list.into_iter().map(Favorite::from).collect())
        })
        .await?
    }
}
