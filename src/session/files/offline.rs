//! Offline setups belong to the owner, not the workspace. Only accepted additions enter history.

use super::{WorkspaceFiles, name_of};
use api_types::{
    Audience,
    workspace::{ItemRecipe, OfflineChange, OfflineSetup},
};
use foundation::ItemId;
use handlers::Handlers;
use serde::{Deserialize, Serialize};
use sessions::session::{Command, Handle, Refusal, Reply};
use std::{io, path::Path, sync::Arc};
use workspace::{Source, WorkspaceItem, store::DocCommand};

const MOST_RECENT: usize = 20;

#[derive(Serialize, Deserialize)]
struct Setup {
    id: String,
    favorite: bool,
    recipe: ItemRecipe,
}

impl Setup {
    fn new(recipe: ItemRecipe, favorite: bool) -> Self {
        Self {
            id: ItemId::generate().to_string(),
            favorite,
            recipe,
        }
    }

    fn show(self) -> io::Result<OfflineSetup> {
        let (label, default) = match &self.recipe {
            ItemRecipe::Video { path, label, .. } => (label, name_of(Path::new(path))),
            ItemRecipe::Playlist {
                resolver, label, ..
            } => (label, resolver.clone()),
            ItemRecipe::Live(_) => return Err(invalid("Live streams are not offline setups.")),
        };
        Ok(OfflineSetup {
            id: self.id,
            favorite: self.favorite,
            name: label
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(default),
            recipe: self.recipe,
        })
    }
}

fn invalid(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, reason.to_owned())
}

fn validate(recipe: &ItemRecipe) -> io::Result<()> {
    match recipe {
        ItemRecipe::Live(_) => Err(invalid("Live streams are not offline setups.")),
        ItemRecipe::Video { path, .. } if path.trim().is_empty() => {
            Err(invalid("Choose a video file."))
        }
        ItemRecipe::Playlist { resolver, .. } if resolver.trim().is_empty() => {
            Err(invalid("Choose a playlist resolver."))
        }
        _ => Ok(()),
    }
}

fn same(a: &ItemRecipe, b: &ItemRecipe) -> bool {
    match (a, b) {
        (
            ItemRecipe::Video { path, overlays, .. },
            ItemRecipe::Video {
                path: other,
                overlays: lanes,
                ..
            },
        ) => path == other && overlays == lanes,
        (
            ItemRecipe::Playlist {
                resolver, settings, ..
            },
            ItemRecipe::Playlist {
                resolver: other,
                settings: options,
                ..
            },
        ) => resolver == other && settings == options,
        _ => false,
    }
}

fn record(list: &mut Vec<Setup>, recipe: ItemRecipe) {
    // An explicit duplicate is independent. Prefer the exact name when reopening one.
    let found = list
        .iter()
        .position(|setup| setup.recipe == recipe)
        .or_else(|| list.iter().position(|setup| same(&setup.recipe, &recipe)));
    let setup = if let Some(at) = found {
        let mut setup = list.remove(at);
        if !setup.favorite {
            setup.recipe = recipe;
        }
        setup
    } else {
        Setup::new(recipe, false)
    };
    list.insert(0, setup);
}

fn normalize(recipe: ItemRecipe, handlers: &Handlers) -> io::Result<ItemRecipe> {
    validate(&recipe)?;
    let (item, label) = match recipe {
        ItemRecipe::Video {
            path,
            overlays,
            label,
        } => (
            workspace::intake::video(Path::new(&path), &overlays, handlers),
            label,
        ),
        ItemRecipe::Playlist {
            resolver,
            settings,
            label,
        } => (
            workspace::intake::playlist(&resolver, settings, handlers),
            label,
        ),
        ItemRecipe::Live(_) => return Err(invalid("Live streams are not offline setups.")),
    };
    let item = item.map_err(|error| invalid(&error.reason))?;
    crate::session::project::item_recipe(
        label.as_deref().unwrap_or_default(),
        &item.recipe.source,
        Audience::HOST,
    )
    .ok_or_else(|| invalid("Cannot save this offline setup."))
}

fn change(list: &mut Vec<Setup>, change: OfflineChange, handlers: &Handlers) -> io::Result<()> {
    let mut take = |id: &str| -> io::Result<Setup> {
        let at = list
            .iter()
            .position(|setup| setup.id == id)
            .ok_or_else(|| invalid("This offline setup no longer exists."))?;
        Ok(list.remove(at))
    };
    let setup = match change {
        OfflineChange::Duplicate { recipe } => Setup::new(normalize(recipe, handlers)?, true),
        OfflineChange::Edit { id, recipe } => Setup {
            recipe: normalize(recipe, handlers)?,
            ..take(&id)?
        },
        OfflineChange::Favorite { id, favorite } => Setup {
            favorite,
            ..take(&id)?
        },
        OfflineChange::Remove { id } => {
            take(&id)?;
            return Ok(());
        }
    };
    // Two favorites may deliberately differ only by name. On returning to recents, keep one.
    if !setup.favorite {
        list.retain(|other| other.favorite || !same(&setup.recipe, &other.recipe));
    }
    list.insert(0, setup);
    Ok(())
}

impl WorkspaceFiles {
    pub(in crate::session) async fn command(
        &self,
        handle: &Handle,
        command: Command,
    ) -> Result<Reply, Refusal> {
        let items: &[WorkspaceItem] = match &command {
            Command::Content(DocCommand::AddItems { items, .. }) => items,
            Command::Content(DocCommand::AddResolved { item, .. }) => std::slice::from_ref(item),
            _ => &[],
        };
        let recipes = items
            .iter()
            .filter(|item| matches!(item.recipe.source, Source::Video(_) | Source::Playlist(_)))
            .filter_map(|item| {
                crate::session::project::item_recipe(
                    &item.label,
                    &item.recipe.source,
                    Audience::HOST,
                )
            })
            .collect();
        let reply = handle.command(command)?;
        self.remember(recipes).await;
        Ok(reply)
    }

    async fn remember(&self, recipes: Vec<ItemRecipe>) {
        if recipes.is_empty() || self.storage.is_none() {
            return;
        }
        if let Err(error) = self
            .update(move |list| {
                for recipe in recipes {
                    validate(&recipe)?;
                    record(list, recipe);
                }
                Ok(())
            })
            .await
        {
            tracing::warn!("Could not remember offline setups: {error}");
        }
    }

    pub(crate) async fn change_offline(
        &self,
        edit: OfflineChange,
        handlers: Arc<Handlers>,
    ) -> io::Result<Vec<OfflineSetup>> {
        let list = self
            .update(move |list| change(list, edit, &handlers))
            .await?;
        list.into_iter().map(Setup::show).collect()
    }

    pub(crate) async fn offline(&self) -> io::Result<Vec<OfflineSetup>> {
        let Some(storage) = self.storage.clone() else {
            return Ok(Vec::new());
        };
        let list = tokio::task::spawn_blocking(move || storage.recents.offline()).await??;
        list.into_iter().map(Setup::show).collect()
    }

    async fn update(
        &self,
        edit: impl FnOnce(&mut Vec<Setup>) -> io::Result<()> + Send + 'static,
    ) -> io::Result<Vec<Setup>> {
        let storage = self
            .storage
            .clone()
            .ok_or_else(|| io::Error::other("Offline storage is unavailable."))?;
        let revisions = self.recents.clone();
        tokio::task::spawn_blocking(move || {
            let list = storage.recents.update_offline(|list| {
                edit(list)?;
                let mut recent = 0;
                list.retain(|setup| {
                    recent += usize::from(!setup.favorite);
                    setup.favorite || recent <= MOST_RECENT
                });
                Ok(())
            })?;
            revisions.send_modify(|revision| *revision += 1);
            Ok(list)
        })
        .await?
    }
}

#[cfg(test)]
mod tests;
