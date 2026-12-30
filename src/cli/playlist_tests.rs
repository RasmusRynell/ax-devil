use super::{
    tests::{items, stream_defaults},
    *,
};
use serde_json::{Value, json};
use workspace::Source;

fn playlist(args: &[&str]) -> workspace::PlaylistRecipe {
    let [item]: [workspace::WorkspaceItem; 1] =
        items(&[&["playlist"], args].concat()).try_into().unwrap();
    let Source::Playlist(recipe) = item.recipe.source else {
        panic!("expected a playlist");
    };
    assert!(item.label.is_empty());
    recipe
}

fn absolute(path: &str) -> String {
    std::path::absolute(path)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned()
}

#[test]
fn mot_arguments_become_settings_with_the_root_absolute_and_all_sequences_when_left_out() {
    let root = absolute("data/mot");
    let all = playlist(&["mot_challenge", "data/mot"]);
    assert_eq!(all.resolver, "mot_challenge");
    assert_eq!(Value::Object(all.settings), json!({ "root": root }));

    let selected = playlist(&["mot_challenge", &root, "--sequences", "MOT17-02,MOT17-04"]);
    assert_eq!(
        Value::Object(selected.settings),
        json!({ "root": root, "sequences": ["MOT17-02", "MOT17-04"] })
    );
}

#[test]
fn folder_pair_arguments_are_positional_folders_then_a_registered_handler() {
    let (videos, overlays) = (absolute("v"), absolute("o"));
    let plain = playlist(&["folder_pair", &videos, &overlays, "--handler-type", "CVAT"]);
    assert_eq!(plain.settings["videos_dir"], videos);
    assert_eq!(plain.settings["overlays_dir"], overlays);
    assert_eq!(plain.settings["handler_type"], "CVAT");

    let mot = playlist(&[
        "folder_pair",
        &videos,
        &overlays,
        "--handler-type",
        "MOT_FILE",
        "--option",
        "width=64",
        "--option",
        "height=48",
    ]);
    assert_eq!(
        mot.settings["options"],
        json!({ "width": 64, "height": 48 })
    );
}

#[test]
fn an_installed_resolver_is_a_playlist_subcommand_with_its_settings_as_arguments() {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/plugins/python-runs/ax-devil-plugin.json");
    let plugin = ::plugins::LoadedPlugin::load(&manifest).unwrap();
    let handlers = Handlers::built_in().with_resolvers(
        plugin
            .resolvers
            .iter()
            .map(|resolver| Arc::clone(resolver) as Arc<dyn handler_api::PlaylistResolver>),
    );
    let root = absolute("data/runs");
    let cli = args::try_parse_from(
        &handlers,
        [
            "ax-devil",
            "playlist",
            "python-runs",
            &root,
            "--runs",
            "a,b",
            "--config",
            "playlist.json",
        ],
    )
    .unwrap();

    assert_eq!(cli.global.config, Some(PathBuf::from("playlist.json")));
    let Some(Command::Playlist { resolver, settings }) = cli.command else {
        panic!("a playlist command opens a playlist");
    };
    assert_eq!(resolver, "python-runs.python-runs");
    assert_eq!(
        Value::Object(settings),
        json!({ "root": root, "runs": ["a", "b"] })
    );

    // A required decoder-options setting needs no flag: a decoder without options has none to give.
    let folder = tempfile::tempdir().unwrap();
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    // A plugin can share a local name with a built-in. Only the two qualified commands remain.
    manifest["handlers"][0]["id"] = json!("mot_challenge");
    manifest["handlers"][0]["settings"]
        .as_array_mut()
        .unwrap()
        .extend([
            json!({ "key": "local_config", "label": "Resolver config", "kind": "text" }),
            json!({ "key": "decoder", "label": "Decoder", "kind": "handler", "required": true }),
            json!({ "key": "options", "label": "Options", "kind": "decoder_options",
                "handler_field": "decoder", "required": true }),
        ]);
    let manifest_path = folder.path().join("ax-devil-plugin.json");
    std::fs::write(&manifest_path, manifest.to_string()).unwrap();
    std::fs::write(folder.path().join("runs.py"), "").unwrap();
    let plugin = ::plugins::LoadedPlugin::load(&manifest_path).unwrap();
    let handlers = Handlers::built_in().with_resolvers(
        plugin
            .resolvers
            .iter()
            .map(|resolver| Arc::clone(resolver) as Arc<dyn handler_api::PlaylistResolver>),
    );
    let open = |name| args::try_parse_from(&handlers, ["ax-devil", "playlist", name, &root]);
    assert!(open("mot_challenge").is_err());
    assert!(matches!(open("builtin.mot_challenge").unwrap().command,
        Some(Command::Playlist { resolver, .. }) if resolver == "mot_challenge"));

    let qualified = "python-runs.mot_challenge";
    let args = [
        "ax-devil",
        "--config",
        "global.json",
        "playlist",
        qualified,
        &root,
        "--decoder",
        "builtin.CVAT",
        "--local-config",
        "plugin-value",
    ];
    for (extra, expected) in [
        (&[][..], "global.json"),
        (&["--config", "playlist.json"], "playlist.json"),
    ] {
        let cli = args::try_parse_from(&handlers, [&args[..], extra].concat()).unwrap();
        assert_eq!(cli.global.config, Some(PathBuf::from(expected)));
        let opened = launch::launch_items(cli.command, &handlers, stream_defaults).unwrap();
        let Source::Playlist(recipe) = &opened[0].recipe.source else {
            panic!("expected an installed playlist");
        };
        assert_eq!(recipe.resolver, qualified);
        assert_eq!(recipe.settings["decoder"], "CVAT");
        assert_eq!(recipe.settings["local_config"], "plugin-value");
        assert_eq!(recipe.settings["options"], json!({}));
    }

    let help = args::try_parse_from(&handlers, ["ax-devil", "playlist", qualified, "--help"])
        .err()
        .expect("resolver help");
    assert_eq!(help.kind(), clap::error::ErrorKind::DisplayHelp);
    let help = help.to_string();
    assert!(
        help.contains("--local-config") && help.contains("--config <PATH>"),
        "{help}"
    );

    // A setting may not repeat an argument every command takes; the plugins crate keeps that list.
    use clap::CommandFactory;
    for arg in Cli::command()
        .get_arguments()
        .filter(|arg| arg.is_global_set())
    {
        let id = arg.get_id().as_str().replace('_', "-");
        let long = arg.get_long().expect("a global option is a flag");
        for name in [id.as_str(), long] {
            assert!(
                ::plugins::RESERVED_SETTING_KEYS.contains(&name),
                "RESERVED_SETTING_KEYS lacks '{name}'"
            );
        }
    }
}
