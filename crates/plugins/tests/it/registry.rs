//! The registry: what is installed, in which order, and which ids each plugin takes.

use crate::common;

use std::{fs, path::Path};

use common::{base, install};
use handler_api::{Decoder, Settings};
use plugins::{LoadedPlugin, Registry, SettingsOwners, load};
use serde_json::{Value, json};

fn first_plugin(path: &Path, owners: &mut SettingsOwners) -> LoadedPlugin {
    let mut loaded = load(path, owners);
    loaded.entries.remove(0).plugin.unwrap()
}

#[test]
fn the_registry_installs_lists_removes_and_keeps_unknown_keys() {
    let root = tempfile::tempdir().expect("root");
    let registry_path = root.path().join("data/ax-devil/plugins.json");
    let first = root.path().join("first");
    let mut acme = base();
    acme["settings"] = json!([{ "key": "label", "label": "Label", "kind": "text" }]);
    install(&first, &acme);

    let mut registry = Registry::read(&registry_path).expect("a missing registry is empty");
    assert!(registry.manifests().is_empty());
    let manifest = registry.install(&first).expect("installs");
    assert_eq!(manifest.id, "acme");
    let duplicate = registry.install(&first).expect_err("duplicate plugin");
    assert_eq!(duplicate.field.as_deref(), Some("id"));
    let mut builtin = base();
    builtin["id"] = json!("builtin");
    let path = install(&root.path().join("reserved"), &builtin);
    assert_eq!(
        registry.install(&path).unwrap_err().field.as_deref(),
        Some("id")
    );
    registry.save().expect("saves");

    // An existing v2 registry with a field from another release and an absolute user path.
    let mut text = json!({"version": 2, "future": {"kept": true},
        "plugins": [{"manifest": manifest.path, "settings": {"label": "release"}}]});
    // A second folder that declares the same id, as one can once the first failed to load when it was installed.
    let second = fs::canonicalize(install(&root.path().join("second"), &base())).expect("second");
    text["plugins"]
        .as_array_mut()
        .expect("plugins")
        .push(json!({ "manifest": second }));
    fs::write(&registry_path, text.to_string()).expect("edit");
    let mut registry = Registry::read(&registry_path).expect("reads");
    let first = registry.manifests().remove(0);
    assert_eq!(registry.manifests().len(), 2);
    // An update claims ids as loading does, from the earlier plugins only: the one that loads can be updated, and
    // the later duplicate cannot take the id.
    registry
        .update(0, &first)
        .expect("the plugin that loads updates");
    let error = registry
        .update(1, &second)
        .expect_err("the duplicate stays refused");
    assert_eq!(error.field.as_deref(), Some("id"));
    // Identical local handler names remain selectable even when another provider is installed first.
    let mut beta = base();
    beta["id"] = json!("beta");
    let beta = install(&root.path().join("beta"), &beta);
    let mut both = registry.clone();
    both.install(&beta)
        .expect("same handler id, separate plugins");
    both.save().unwrap();
    let loaded = load(&registry_path, &mut SettingsOwners::default());
    let plugin = loaded.entries[0].plugin.as_ref().unwrap();
    assert_eq!(plugin.settings.text("label"), Some("release"));
    let ids: Vec<_> = loaded
        .decoders()
        .iter()
        .map(|d| d.spec().id.clone())
        .collect();
    assert_eq!(ids, ["acme.acme", "beta.acme"]);
    let mut taking = base();
    taking["id"] = json!("beta");
    let taking = install(&root.path().join("taking"), &taking);
    let before = both.manifests();
    let error = both
        .update(0, &taking)
        .expect_err("beta would stop loading");
    assert!(error.reason.contains("beta"), "{error}");
    assert_eq!(both.manifests(), before);
    let error = registry.remove("acme").expect_err("the id names two");
    assert!(error.0.contains("declared by 2 plugins"), "{error}");
    assert_eq!(registry.manifests().len(), 2);
    assert_eq!(registry.remove(first.to_str().expect("utf-8")), Ok(true));
    assert_eq!(registry.manifests(), [second]);
    assert_eq!(registry.remove("acme"), Ok(true));
    assert_eq!(registry.remove("acme"), Ok(false));
    registry.save().expect("saves");
    let saved: Value =
        serde_json::from_str(&fs::read_to_string(&registry_path).expect("file")).expect("json");
    assert_eq!(saved["future"], json!({"kept": true}));
    assert_eq!(saved["plugins"], json!([]));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&registry_path)
            .expect("stat")
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "the registry is private");
    }
}

#[test]
fn a_broken_registry_or_plugin_loads_the_rest_and_is_listed() {
    let root = tempfile::tempdir().expect("root");
    let registry_path = root.path().join("plugins.json");
    let good = install(&root.path().join("good"), &base());
    let mut broken_manifest = base();
    broken_manifest["id"] = json!("broken");
    broken_manifest["protocol"] = json!(9);
    let broken = install(&root.path().join("broken"), &broken_manifest);
    let missing = root.path().join("gone/ax-devil-plugin.json");
    let entry = |manifest: &Path| json!({ "manifest": manifest });
    fs::write(
        &registry_path,
        json!({ "version": 2, "plugins": [entry(&broken), entry(&missing), entry(&good), entry(&good)] }).to_string(),
    )
    .expect("registry");

    let mut owners = SettingsOwners::default();
    let loaded = load(&registry_path, &mut owners);
    assert!(loaded.registry.is_none());
    let outcome: Vec<Option<&str>> = loaded
        .entries
        .iter()
        .map(|entry| {
            entry
                .plugin
                .as_ref()
                .err()
                .map(|error| error.field.as_deref().unwrap_or("file"))
        })
        .collect();
    assert_eq!(outcome, [Some("protocol"), Some("file"), None, Some("id")]);
    assert_eq!(loaded.decoders().len(), 1);

    fs::write(&registry_path, "{ not json").expect("registry");
    let loaded = load(&registry_path, &mut owners);
    assert!(loaded.registry.is_some() && loaded.entries.is_empty() && loaded.decoders().is_empty());

    fs::write(&registry_path, r#"{"version":3,"plugins":[]}"#).expect("registry");
    let reason = load(&registry_path, &mut owners)
        .registry
        .expect("refused")
        .0;
    assert!(reason.contains("newer ax-devil"), "{reason}");
}

#[test]
fn a_plugins_settings_are_stored_in_its_entry_and_change_its_code_identity() {
    let root = tempfile::tempdir().expect("root");
    let registry_path = root.path().join("plugins.json");
    let mut manifest = base();
    manifest["settings"] = json!([{ "key": "model", "label": "Model", "kind": "file" }]);
    let file = install(&root.path().join("acme"), &manifest);
    let fresh = || first_plugin(&registry_path, &mut SettingsOwners::default());
    let identity = |plugin: LoadedPlugin| plugin.decoders[0].code_hash().unwrap();
    // A v2 registry that saved settings before they carried their plugin id.
    let settings = json!({"model": "/models/a.onnx"});
    let document = json!({"version": 2, "plugins": [
        {"manifest": file, "settings": settings, "future": {"kept": true}}
    ]})
    .to_string();
    fs::write(&registry_path, &document).unwrap();
    let mut owners = SettingsOwners::default();
    let configured = identity(first_plugin(&registry_path, &mut owners));
    manifest["id"] = json!("replacement");
    fs::write(&file, manifest.to_string()).unwrap();
    let replaced = first_plugin(&registry_path, &mut owners);
    assert!(replaced.settings.declared().is_empty());
    assert_eq!(fs::read_to_string(&registry_path).unwrap(), document);
    let mut registry = owners.read(&registry_path).unwrap();
    registry.save().unwrap();
    assert!(fresh().settings.declared().is_empty());
    manifest["id"] = json!("acme");
    fs::write(&file, manifest.to_string()).unwrap();
    registry.update(0, &file).unwrap();
    registry.save().unwrap();
    let saved: Value = serde_json::from_slice(&fs::read(&registry_path).unwrap()).unwrap();
    assert_eq!(saved["plugins"][0]["settings"], settings);
    assert_eq!(saved["plugins"][0]["future"], json!({"kept": true}));
    assert_eq!(identity(fresh()), configured);
    registry.set_settings(0, Settings::new(), false).unwrap();
    registry.save().expect("saves");
    assert_ne!(identity(fresh()), configured);
}

#[test]
fn a_changed_form_keeps_only_compatible_overrides_for_the_same_plugin() {
    let root = tempfile::tempdir().unwrap();
    let registry_path = root.path().join("plugins.json");
    let mut registry = Registry::read(&registry_path).unwrap();
    let mut manifest = base();
    manifest["settings"] = json!([
        { "key": "model", "label": "Model", "kind": "file" },
        { "key": "depth", "label": "Depth", "kind": "integer", "default": 4 },
        { "key": "camera", "label": "Camera", "kind": "text" }
    ]);
    let original = install(&root.path().join("first"), &manifest);
    registry.install(&original).unwrap();
    let values = serde_json::from_value(json!({"model": "$HOME/a", "depth": 2})).unwrap();
    registry.set_settings(0, values, false).unwrap();
    registry.save().unwrap();
    let effective = || {
        let plugin = first_plugin(&registry_path, &mut SettingsOwners::default());
        Value::Object(plugin.settings.declared())
    };

    manifest["settings"][1]["min"] = json!(3);
    fs::write(&original, manifest.to_string()).unwrap();
    assert_eq!(effective(), json!({"model": "$HOME/a", "depth": 4}));

    // A stale saved value must not block a valid edit or pin the current default.
    let patch = Settings::from_iter([("camera".into(), json!("side"))]);
    registry.set_settings(0, patch, true).unwrap();
    registry.save().unwrap();
    assert_eq!(effective()["camera"], "side");
    manifest["settings"][1]["min"] = json!(0);
    manifest["settings"][1]["default"] = json!(6);
    manifest["settings"][2]["kind"] = json!("integer");
    let moved = install(&root.path().join("next"), &manifest);
    registry.update(0, &moved).unwrap();
    registry.save().unwrap();
    // Both overrides would be valid again. Neither the merge nor the update kept a stale value.
    manifest["settings"][2]["kind"] = json!("text");
    fs::write(&moved, manifest.to_string()).unwrap();
    assert_eq!(effective(), json!({"model": "$HOME/a", "depth": 6}));

    manifest["id"] = json!("other");
    fs::write(&moved, manifest.to_string()).unwrap();
    assert_eq!(effective(), json!({"depth": 6}));
    registry.update(0, &moved).unwrap();
    registry.save().unwrap();
    manifest["id"] = json!("acme");
    fs::write(&moved, manifest.to_string()).unwrap();
    assert_eq!(effective(), json!({"depth": 6}));
}
