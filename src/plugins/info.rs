//! What [`PluginsInfo`](api_types::handlers::PluginsInfo) lists: one entry per plugin, built-in or installed.

use api_types::{
    GuestPluginFrontend,
    handlers::{
        CommandInfo, ContributionRow, LaneReaderInfo, PluginInfo, PluginSource, PluginStatus,
        PluginsInfo, ReaderKind,
    },
};
use handler_api::{Decoder, Deriver, Field, FieldKind, PlaylistResolver};
use handlers::Handlers;
use plugins::{Handler, Loaded, LoadedPlugin, PluginTask};
use std::{collections::HashMap, fmt::Write as _, path::PathBuf, sync::Arc};

/// The frontends of the plugins that loaded in `info`, as a Guest may load them: each with its plugin's choice and
/// integer settings, defaults filled in, and nothing else of the plugin. Text and path settings never leave.
pub(super) fn guest_frontends(info: &PluginsInfo) -> Vec<GuestPluginFrontend> {
    info.plugins
        .iter()
        .filter_map(|plugin| match &plugin.status {
            PluginStatus::Loaded {
                id,
                settings,
                values,
                frontend: Some(url),
                ..
            } => {
                let projected: serde_json::Map<_, _> = settings
                    .iter()
                    .filter_map(
                        |Field {
                             key, kind, default, ..
                         }| {
                            let safe = matches!(
                                kind,
                                FieldKind::Choice { .. } | FieldKind::Integer { .. }
                            );
                            let value = values.get(key).or(default.as_ref()).filter(|_| safe)?;
                            Some((key.clone(), value.clone()))
                        },
                    )
                    .collect();
                Some(GuestPluginFrontend {
                    id: id.clone(),
                    url: url.clone(),
                    settings: projected,
                })
            }
            PluginStatus::Loaded { frontend: None, .. } | PluginStatus::Failed { .. } => None,
        })
        .collect()
}

fn row(kind: &str, id: &str, name: &str, detail: String) -> ContributionRow {
    ContributionRow {
        kind: kind.to_owned(),
        id: id.to_owned(),
        name: name.to_owned(),
        detail,
        skipped: None,
    }
}

fn decoder_row(decoder: &Arc<dyn Decoder>) -> ContributionRow {
    let spec = decoder.spec();
    row("decoder", &spec.id, &spec.name, spec.extensions.join(" "))
}

fn deriver_row(deriver: &Arc<dyn Deriver>) -> ContributionRow {
    let spec = deriver.spec();
    row("derived_lane", &spec.id, &spec.name, String::new())
}

fn resolver_row(resolver: &Arc<dyn PlaylistResolver>) -> ContributionRow {
    let spec = resolver.spec();
    row("playlist_resolver", &spec.id, &spec.name, String::new())
}

/// A plugin that ships with the app: it has handlers and nothing else.
fn built_in(id: String, rows: Vec<ContributionRow>) -> PluginInfo {
    PluginInfo {
        source: PluginSource::BuiltIn,
        status: PluginStatus::Loaded {
            id: format!("builtin.{id}"),
            name: id,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            rows,
            settings: Vec::new(),
            values: serde_json::Map::new(),
            frontend: None,
            commands: Vec::new(),
            readers: Vec::new(),
        },
    }
}

/// One entry per built-in plugin, in the order its first handler appears.
pub(super) fn built_in_info(built_in_handlers: &Handlers) -> Vec<PluginInfo> {
    let mut groups: Vec<(String, Vec<ContributionRow>)> = Vec::new();
    let mut add =
        |plugin: &str, row: ContributionRow| match groups.iter_mut().find(|(id, _)| id == plugin) {
            Some((_, rows)) => rows.push(row),
            None => groups.push((plugin.to_owned(), vec![row])),
        };
    for decoder in built_in_handlers.decoders() {
        add(&decoder.spec().plugin, decoder_row(decoder));
    }
    for deriver in built_in_handlers.derivers() {
        add(&deriver.spec().plugin, deriver_row(deriver));
    }
    for resolver in built_in_handlers.resolvers() {
        add(&resolver.spec().plugin, resolver_row(resolver));
    }
    groups
        .into_iter()
        .map(|(id, rows)| built_in(id, rows))
        .collect()
}

/// What loading the registry made: the listing, and what the routes find a task or a view's files by.
pub(super) struct Installed {
    pub plugins: Vec<PluginInfo>,
    /// The tasks of the plugins that loaded.
    pub tasks: Vec<Arc<PluginTask>>,
    /// The folder of each plugin that has views, by the token its view addresses carry.
    pub roots: HashMap<String, PathBuf>,
}

/// `path` as a URL path: `/` between its parts, anything but letters, digits and `-._~` percent-encoded.
fn url_path(path: &std::path::Path) -> String {
    let mut encoded = String::new();
    for byte in path.to_string_lossy().replace('\\', "/").bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            // Writing to a String cannot fail.
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

/// The listing of one plugin that loaded, with the token its frontend files are served under.
fn loaded_status(plugin: &LoadedPlugin, token: &str) -> PluginStatus {
    let manifest = &plugin.manifest;
    let mut rows = Vec::new();
    let mut commands = Vec::new();
    let mut readers = Vec::new();
    let frontend = manifest.frontend.as_ref().map(|entry| {
        rows.push(row(
            "frontend",
            "frontend",
            "Frontend",
            entry.display().to_string(),
        ));
        let entry_name = entry.file_name().map(std::path::Path::new).unwrap_or(entry);
        format!("/plugins/{token}/{}", url_path(entry_name))
    });
    for handler in &manifest.handlers {
        let (name, detail) = match handler {
            Handler::Decoder(decoder) => (&decoder.name, decoder.extensions.join(" ")),
            Handler::DerivedLane(deriver) => {
                readers.push(LaneReaderInfo {
                    id: manifest.qualified(&deriver.id),
                    kind: ReaderKind::DerivedLane,
                    name: deriver.name.clone(),
                    lanes: deriver.inputs.lanes.clone(),
                    video: deriver.inputs.video,
                    options: deriver.options.fields.clone(),
                });
                (
                    &deriver.name,
                    deriver.description.clone().unwrap_or_default(),
                )
            }
            Handler::PlaylistResolver(resolver) => (&resolver.name, String::new()),
            Handler::Task(task) => {
                readers.push(LaneReaderInfo {
                    id: manifest.qualified(&task.id),
                    kind: ReaderKind::Task,
                    name: task.name.clone(),
                    lanes: task.inputs.lanes.clone(),
                    video: task.inputs.video,
                    options: task.options.fields.clone(),
                });
                (&task.name, task.description.clone().unwrap_or_default())
            }
            Handler::Command(command) => {
                commands.push(CommandInfo {
                    id: manifest.qualified(&command.id),
                    title: command.title.clone(),
                    on: command.on,
                    key: command.shortcut.clone(),
                    runs: manifest.qualified(&command.runs),
                });
                (
                    &command.title,
                    format!("{} runs {}", command.on, command.runs),
                )
            }
        };
        rows.push(row(handler.kind(), handler.id(), name, detail));
    }
    rows.extend(plugin.skipped.iter().map(|skipped| ContributionRow {
        kind: skipped.kind.clone(),
        id: skipped.id.clone().unwrap_or_default(),
        name: skipped.id.clone().unwrap_or_else(|| skipped.kind.clone()),
        detail: String::new(),
        skipped: Some(skipped.reason.clone()),
    }));
    PluginStatus::Loaded {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        rows,
        settings: manifest.settings.fields.clone(),
        values: plugin.settings.declared(),
        frontend,
        commands,
        readers,
    }
}

/// One entry per registry entry. A plugin that has a frontend keeps the token it had in `before` while it stays in the
/// same frontend directory, unless `rotate_folder` matches its plugin folder (on explicit update or reread, so the
/// browser imports fresh ES modules).
pub(super) fn installed_info(
    loaded: &Loaded,
    before: &HashMap<String, PathBuf>,
    rotate_folder: Option<&std::path::Path>,
) -> Installed {
    let mut installed = Installed {
        plugins: Vec::new(),
        tasks: Vec::new(),
        roots: HashMap::new(),
    };
    for entry in &loaded.entries {
        let source = PluginSource::Installed {
            manifest: entry.manifest.display().to_string(),
            folder: entry
                .manifest
                .parent()
                .unwrap_or_else(|| std::path::Path::new("."))
                .display()
                .to_string(),
        };
        let status = match &entry.plugin {
            Ok(plugin) => {
                let folder = plugin.manifest.folder();
                let frontend_dir =
                    plugin
                        .manifest
                        .frontend
                        .as_ref()
                        .map(|entry| match entry.parent() {
                            Some(parent) if !parent.as_os_str().is_empty() => folder.join(parent),
                            _ => folder.to_path_buf(),
                        });
                let rotate = rotate_folder.is_some_and(|target| target == folder);
                let token = if rotate {
                    foundation::random_token()
                } else {
                    frontend_dir
                        .as_ref()
                        .and_then(|dir| {
                            before
                                .iter()
                                .find_map(|(token, root)| (root == dir).then(|| token.clone()))
                        })
                        .unwrap_or_else(foundation::random_token)
                };
                let status = loaded_status(plugin, &token);
                if let Some(dir) = frontend_dir {
                    installed.roots.insert(token, dir);
                }
                installed.tasks.extend(plugin.tasks.iter().cloned());
                status
            }
            Err(error) => PluginStatus::Failed {
                reason: error.capitalised(),
            },
        };
        installed.plugins.push(PluginInfo { source, status });
    }
    installed
}

#[cfg(test)]
mod tests {
    use super::guest_frontends;
    use serde_json::json;

    /// A Guest's frontend gets the plugin's choice and integer settings, a default for one not stored, and never a text
    /// setting, a path, a reader or a failed plugin's reason.
    #[test]
    fn a_guest_frontend_carries_only_the_choice_and_integer_settings_of_a_loaded_plugin() {
        let field = |name: &str, kind: serde_json::Value| json!({ "key": name, "label": name, "kind": kind, "required": false, "default": "D" });
        let info = serde_json::from_value(json!({ "plugins": [
            { "source": { "kind": "built_in" }, "status": { "state": "loaded",
                "id": "acme", "name": "Acme", "version": "1", "rows": [],
                "settings": [
                    field("title", json!({ "kind": "Text" })),
                    field("mode", json!({ "kind": "Choice", "choices": ["D", "E"] })),
                    field("depth", json!({ "kind": "Integer", "min": 0 })),
                    field("root", json!({ "kind": "Folder" })),
                    field("model", json!({ "kind": "File", "extensions": [".onnx"] })),
                ],
                "values": { "title": "SECRET_TOKEN", "depth": 3, "root": "/home/SECRET", "model": "/home/SECRET.onnx" },
                "frontend": "/plugins/t/entry.js",
                "commands": [], "readers": [] } },
            { "source": { "kind": "built_in" }, "status": { "state": "failed", "reason": "SECRET" } },
        ] }))
        .unwrap();
        let frontends = guest_frontends(&info);
        assert_eq!(frontends.len(), 1);
        assert_eq!(frontends[0].id, "acme");
        assert_eq!(frontends[0].url, "/plugins/t/entry.js");
        let settings = serde_json::Value::Object(frontends[0].settings.clone());
        assert_eq!(settings, json!({ "mode": "D", "depth": 3 }));
    }
}
