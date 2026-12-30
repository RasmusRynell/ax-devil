//! Routes for the decoders and playlist resolvers the app knows and the plugins that provide them.

use crate::{AppState, Failure};
use api_types::{
    Audience,
    handlers::{DecoderInfo, HandlersInfo, PluginSource, PluginStatus, PluginsInfo, ResolverInfo},
};
use axum::{Json, extract::State, http::StatusCode};
use foundation::UserError;
use std::collections::HashMap;

/// A refusal for Owner routes, including the host's paths and reasons.
pub(super) fn refuse(status: StatusCode, error: &UserError) -> Failure {
    (status, Json(api_types::project(error, Audience::HOST)))
}

/// The names of the installed plugins that loaded, by plugin id: a built-in is not "from" a plugin the user installed.
fn installed_names(info: &PluginsInfo) -> HashMap<&str, &str> {
    info.plugins
        .iter()
        .filter_map(|plugin| match (&plugin.source, &plugin.status) {
            (PluginSource::Installed { .. }, PluginStatus::Loaded { id, name, .. }) => {
                Some((id.as_str(), name.as_str()))
            }
            _ => None,
        })
        .collect()
}

/// The decoders and resolvers the app knows, with the form each decoder's options and resolver's settings take.
pub(crate) async fn get_handlers(State(state): State<AppState>) -> Json<HandlersInfo> {
    let handlers = state.plugins.handlers();
    let decoders = handlers.decoders().iter().map(|decoder| {
        let spec = decoder.spec();
        DecoderInfo {
            handler: spec.id.clone(),
            display_name: spec.name.clone(),
            description: spec.description.clone(),
            extensions: spec.extensions.clone(),
            topics: spec.topics.clone(),
            options: spec.options.fields.clone(),
            live: decoder.spec().live,
        }
    });
    let plugins = state.plugins.info();
    let names = installed_names(&plugins);
    let resolvers = handlers.resolvers().iter().map(|resolver| {
        let spec = resolver.spec();
        ResolverInfo {
            id: spec.id.clone(),
            display_name: spec.name.clone(),
            description: spec.description.clone(),
            plugin: spec
                .id
                .split_once('.')
                .and_then(|(provider, _)| names.get(provider))
                .map(|name| (*name).to_owned()),
            fields: spec.form.fields.clone(),
        }
    });
    Json(HandlersInfo {
        decoders: decoders.collect(),
        resolvers: resolvers.collect(),
    })
}

/// The built-in and installed plugins, with the reason for each that did not load.
pub(crate) async fn get_plugins(State(state): State<AppState>) -> Json<PluginsInfo> {
    Json(PluginsInfo::clone(&state.plugins.info()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        plugins::Plugins,
        test_support::{TestApp, json},
    };
    use axum::{body::Body, http::Request};
    use handlers::Handlers;
    use serde_json::{Value, json};

    fn row<'a>(rows: &'a Value, key: &str, id: &str) -> &'a Value {
        rows.as_array()
            .unwrap()
            .iter()
            .find(|row| row[key] == id)
            .unwrap_or_else(|| panic!("missing {key} {id}"))
    }

    #[tokio::test]
    async fn handlers_list_decoder_descriptions_resolver_forms_and_installed_providers() {
        let test = TestApp::over(|folder| {
            // An installed plugin can share a built-in resolver's name without providing it.
            let manifest = json!({
                "manifest": 2, "protocol": 3, "id": "folder_pair", "name": "Custom pairs",
                "version": "1", "program": ["python3"], "handlers": [{
                    "kind": "playlist_resolver", "id": "pairs", "name": "Pairs", "description": "Custom pairs"
                }]
            });
            let file = folder.join("ax-devil-plugin.json");
            std::fs::write(&file, manifest.to_string()).unwrap();
            let plugins = Plugins::new(Ok(folder.join("plugins.json")), Handlers::built_in());
            plugins.install(&file).unwrap();
            plugins
        });
        let request = Request::builder()
            .uri("/api/handlers")
            .body(Body::empty())
            .unwrap();
        let (status, body) = test.send(request).await;
        assert_eq!(status, StatusCode::OK);
        let info = json(&body);

        let decoder = |id| row(&info["decoders"], "handler", id);
        assert!(
            decoder("UVG_VCM")["description"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        );
        assert!(decoder("MOT_FILE").get("description").is_none());

        let resolver = |id| row(&info["resolvers"], "id", id);
        assert_eq!(resolver("folder_pair.pairs")["plugin"], "Custom pairs");
        let mot = resolver("mot_challenge");
        let pair = resolver("folder_pair");
        assert!(mot.get("plugin").is_none() && pair.get("plugin").is_none());
        let root = row(&mot["fields"], "key", "root");
        assert_eq!(root["kind"]["kind"], "Folder");
        assert_eq!(root["required"], true);
        assert_eq!(
            row(&mot["fields"], "key", "sequences")["kind"],
            json!({ "kind": "Scan", "depends_on": ["root"] })
        );
        assert_eq!(
            row(&pair["fields"], "key", "options")["kind"],
            json!({ "kind": "DecoderOptions", "handler_field": "handler_type" })
        );
    }

    #[tokio::test]
    async fn the_plugins_list_groups_the_frame_and_track_decoders_by_their_provider() {
        let test = TestApp::new();
        let request = Request::builder()
            .uri("/api/plugins")
            .body(Body::empty())
            .unwrap();
        let (status, body) = test.send(request).await;
        assert_eq!(status, StatusCode::OK);
        let info: PluginsInfo = serde_json::from_slice(&body).unwrap();

        let providers = |handler: &str| {
            info.plugins
                .iter()
                .filter_map(|entry| match &entry.status {
                    PluginStatus::Loaded { id, rows, .. }
                        if rows.iter().any(|row| row.id == handler) =>
                    {
                        Some(id.as_str())
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        for handler in [
            "ADF_V1_FRAME",
            "ADF_V1_CONSOLIDATED",
            "ADF_V1_OBJECT_SNAPSHOT",
        ] {
            assert_eq!(providers(handler), ["builtin.adf-v1"], "{handler}");
        }
        for handler in ["ADF_BETA_FRAME", "ADF_BETA_CONSOLIDATED"] {
            assert_eq!(providers(handler), ["builtin.adf-v1-beta"], "{handler}");
        }
    }
}
