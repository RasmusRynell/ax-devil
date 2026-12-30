//! Scenarios that need no items.

use super::{Build, Recording, Scene, content};
use api_types::GuestPluginFrontend;
use serde_json::json;

/// The scenarios of this file.
pub(super) const SCENARIOS: &[(&str, Build)] = &[("empty", empty)];

/// A fresh session; then the same workspace restored from a recovery copy, where Keep leads to `kept` and Discard to
/// `discarded`, which are the Docs the backend sends after each. From `initial`, a rename of the workspace to
/// `Review 0` and then `Review 29`.
fn empty() -> Recording {
    let mut scene = Scene::new();
    let mut recording = Recording::initial(&scene);
    // Sharing plugin views and reloading the plugin both change the Guest projection without changing the Doc.
    for (name, token) in [("plugin-views", "tok1"), ("plugin-reload", "tok2")] {
        let frontend = GuestPluginFrontend {
            id: "demo".into(),
            url: format!("/plugins/{token}/entry.js"),
            settings: serde_json::Map::from_iter([("mode".into(), json!("a"))]),
        };
        recording.state_with_frontends(name, scene.session(), Some(&[frontend]));
    }
    let rename = |name: &str| content("renameWorkspace", json!({ "name": name, "epoch": 0 }));
    let names = [
        (rename("Review 0"), "review-0"),
        (rename("Review 29"), "review-29"),
        (rename("Review 0"), "review-0"),
    ];
    recording.chain("initial", scene.session(), names);
    scene.restore();
    recording.state("recovered", scene.session());
    let epoch = scene.session().doc.workspace.epoch;
    for (kind, to) in [("keep", "kept"), ("discard", "discarded")] {
        let command = json!({ "type": "workspace", "command": { "type": kind, "epoch": epoch } });
        recording.step("recovered", &mut scene.session().clone(), command, to);
    }
    recording
}
