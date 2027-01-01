//! What a patch may change: only the keys it names.

use crate::*;
use serde_json::json;

#[test]
fn patches_from_stale_copies_keep_each_other_and_the_revision_rises_with_each_write() {
    let folder = tempfile::tempdir().unwrap();
    let settings = Settings::load(&folder.path().join("settings.json")).unwrap();
    let first = settings.state().revision();
    let only = |key: &str, value: Value| Patch {
        set: BTreeMap::from([(key.to_owned(), value)]),
        ..Patch::default()
    };

    settings
        .patch(&only("camera.overlay", json!("mqtt")))
        .unwrap();
    let state = settings
        .patch(&Patch {
            set: BTreeMap::from([("scan.range".to_owned(), json!("10.0.0.0/24"))]),
            shortcuts_set: BTreeMap::from([("exit".to_owned(), Some("Ctrl+Alt+Q".to_owned()))]),
            ..Patch::default()
        })
        .unwrap();
    assert_eq!(
        state.values()["camera.overlay"],
        "mqtt",
        "a key not named is not touched"
    );
    assert_eq!(state.values()["scan.range"], "10.0.0.0/24");
    assert_eq!(
        state.shortcuts(shortcuts::COMMANDS)["exit"].as_deref(),
        Some("Ctrl+Alt+Q")
    );
    assert_eq!(state.revision(), first + 2);

    let reset = Patch {
        reset: BTreeSet::from(["camera.overlay".to_owned()]),
        shortcuts_reset: BTreeSet::from(["exit".to_owned()]),
        ..Patch::default()
    };
    let state = settings.patch(&reset).unwrap();
    assert_eq!(state.values()["camera.overlay"], "datahub");
    assert_eq!(
        state.shortcuts(shortcuts::COMMANDS)["exit"],
        shortcuts::effective(shortcuts::COMMANDS, &BTreeMap::new())["exit"]
    );
    assert_eq!(state.values()["scan.range"], "10.0.0.0/24");
}
