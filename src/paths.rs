//! Where ax-devil keeps its files: the XDG folders, falling back to the home folder.
//!
//! The environment is passed in as a lookup so tests never change the process environment.

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

/// Reads one environment variable.
pub type Env<'a> = &'a dyn Fn(&str) -> Option<OsString>;

/// The files and folders a launch uses, each from its command-line override or the XDG default.
pub struct Paths {
    /// The settings file. Its folder is created, private to the user, when the file is first written.
    pub config_file: PathBuf,
    /// The standard folder for cached video indexes and decoded frames.
    default_cache_dir: PathBuf,
    /// The `--cache-dir` override, which beats the `storage.cache_dir` setting.
    cache_override: Option<PathBuf>,
    /// The standard folder of the user's render catalogs.
    default_catalog_dir: PathBuf,
    /// The log file.
    pub log_file: PathBuf,
    /// The recent workspaces list.
    pub recent_file: PathBuf,
    /// The folder of the recovery copies of unsaved workspaces.
    pub recovery_dir: PathBuf,
}

impl Paths {
    /// The paths for this launch; `config` and `cache_dir` are the `--config` and `--cache-dir` overrides. A
    /// `--config` file must exist, while the default settings file may be missing until it is first saved.
    pub fn resolve(
        env: Env,
        config: Option<PathBuf>,
        cache_dir: Option<PathBuf>,
    ) -> Result<Self, String> {
        let state = folder(env, "XDG_STATE_HOME", ".local/state")?;
        Ok(Self {
            config_file: match config {
                Some(path) if !path.exists() => {
                    return Err(format!("Config file does not exist: {}", path.display()));
                }
                Some(path) => path,
                None => folder(env, "XDG_CONFIG_HOME", ".config")?.join("settings.json"),
            },
            default_cache_dir: folder(env, "XDG_CACHE_HOME", ".cache")?,
            cache_override: cache_dir,
            default_catalog_dir: data_folder(env)?.join("catalogs"),
            log_file: state.join("logs/ax-devil.log"),
            recent_file: state.join("recent-workspaces.json"),
            recovery_dir: state.join("unsaved-workspaces"),
        })
    }

    /// The cache folder: an explicit `--cache-dir`, otherwise the fallible storage-setting resolver.
    pub fn cache_dir(&self, settings: &settings::Settings) -> Result<PathBuf, settings::Error> {
        match &self.cache_override {
            Some(folder) => Ok(folder.clone()),
            None => settings.folder("storage.cache_dir", &self.default_cache_dir),
        }
    }

    /// The catalog folder, through the same fallible resolver as every configured storage path.
    pub fn catalog_dir(&self, settings: &settings::Settings) -> Result<PathBuf, settings::Error> {
        settings.folder("storage.catalog_dir", &self.default_catalog_dir)
    }
}

/// The desktop shell and CLI discover the same running backend by its bound port.
pub fn owner_file(port: u16) -> Result<PathBuf, String> {
    Ok(folder(
        &|name| std::env::var_os(name),
        "XDG_STATE_HOME",
        ".local/state",
    )?
    .join("local")
    .join(format!("{port}.key")))
}

/// Persistent self-signed TLS material for direct HTTPS sharing without an external proxy.
pub fn tls_dir() -> Result<PathBuf, String> {
    Ok(folder(
        &|name| std::env::var_os(name),
        "XDG_STATE_HOME",
        ".local/state",
    )?
    .join("tls"))
}

/// The registry of installed plugins, `plugins.json` in the data folder. It has no command-line override, so the
/// handlers can be built before the command line is read.
pub fn plugins_file(env: Env) -> Result<PathBuf, String> {
    Ok(data_folder(env)?.join("plugins.json"))
}

pub(crate) fn data_folder(env: Env) -> Result<PathBuf, String> {
    folder(env, "XDG_DATA_HOME", ".local/share")
}

/// The `ax-devil` folder under one XDG base: its variable when absolute, else `home_relative` under the home folder
/// (`HOME`, or `USERPROFILE` where Windows sets no `HOME`).
fn folder(env: Env, variable: &str, home_relative: &str) -> Result<PathBuf, String> {
    let absolute = |name: &str| {
        env(name)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    let base = match absolute(variable) {
        Some(base) => base,
        None => ["HOME", "USERPROFILE"]
            .into_iter()
            .find_map(absolute)
            .ok_or_else(|| format!("Cannot find the home folder: set HOME or {variable}"))?
            .join(Path::new(home_relative)),
    };
    Ok(base.join("ax-devil"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn paths(vars: &[(&str, &str)], config: Option<&str>) -> Result<Paths, String> {
        resolve(vars, config, None)
    }

    fn resolve(
        vars: &[(&str, &str)],
        config: Option<&str>,
        cache_dir: Option<&str>,
    ) -> Result<Paths, String> {
        let vars: HashMap<_, _> = vars.iter().copied().collect();
        let env = |name: &str| vars.get(name).map(OsString::from);
        Paths::resolve(
            &env,
            config.map(PathBuf::from),
            cache_dir.map(PathBuf::from),
        )
    }

    fn preferences() -> (tempfile::TempDir, settings::Settings) {
        let folder = tempfile::tempdir().unwrap();
        let settings = settings::Settings::load(&folder.path().join("settings.json")).unwrap();
        (folder, settings)
    }

    #[test]
    fn xdg_homes_win_when_absolute_and_the_home_folder_fills_in_the_rest() {
        let (_folder, settings) = preferences();
        let xdg = [
            ("HOME", "/home/me"),
            ("XDG_CONFIG_HOME", "/x/config"),
            ("XDG_STATE_HOME", "/x/state"),
            ("XDG_CACHE_HOME", "/x/cache"),
            ("XDG_DATA_HOME", "/x/data"),
        ];
        let found = paths(&xdg, None).unwrap();
        assert_eq!(
            found.config_file,
            Path::new("/x/config/ax-devil/settings.json")
        );
        assert_eq!(
            found.cache_dir(&settings).unwrap(),
            Path::new("/x/cache/ax-devil")
        );
        assert_eq!(
            found.catalog_dir(&settings).unwrap(),
            Path::new("/x/data/ax-devil/catalogs")
        );
        assert_eq!(
            found.log_file,
            Path::new("/x/state/ax-devil/logs/ax-devil.log")
        );
        assert_eq!(
            found.recent_file,
            Path::new("/x/state/ax-devil/recent-workspaces.json")
        );
        assert_eq!(
            found.recovery_dir,
            Path::new("/x/state/ax-devil/unsaved-workspaces")
        );
        let env = |name: &str| {
            xdg.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        };
        assert_eq!(
            plugins_file(&env).unwrap(),
            Path::new("/x/data/ax-devil/plugins.json")
        );

        let relative = [
            ("HOME", "/home/me"),
            ("XDG_CONFIG_HOME", "config"),
            ("XDG_CACHE_HOME", ""),
        ];
        let mine = tempfile::NamedTempFile::new().unwrap();
        let found = paths(&relative, mine.path().to_str()).unwrap();
        assert_eq!(found.config_file, mine.path());
        assert_eq!(
            found.cache_dir(&settings).unwrap(),
            Path::new("/home/me/.cache/ax-devil")
        );
        assert_eq!(
            found.catalog_dir(&settings).unwrap(),
            Path::new("/home/me/.local/share/ax-devil/catalogs")
        );
        settings
            .update("storage.catalog_dir", |_| {
                Some(serde_json::json!("/mnt/mine"))
            })
            .unwrap();
        assert_eq!(
            found.catalog_dir(&settings).unwrap(),
            Path::new("/mnt/mine")
        );
        assert_eq!(
            found.log_file,
            Path::new("/home/me/.local/state/ax-devil/logs/ax-devil.log")
        );
        assert_eq!(
            paths(&relative, None).unwrap().config_file,
            Path::new("/home/me/.config/ax-devil/settings.json")
        );
        assert!(paths(&[], None).is_err());
        let windows = paths(&[("USERPROFILE", "/home/win")], None).unwrap();
        assert_eq!(
            windows.cache_dir(&settings).unwrap(),
            Path::new("/home/win/.cache/ax-devil")
        );
    }

    #[test]
    fn a_config_file_named_on_the_command_line_must_exist_but_the_default_need_not() {
        let vars = [("HOME", "/home/me")];
        assert_eq!(
            paths(&vars, Some("/no/such/dir/mine.json")).err().unwrap(),
            "Config file does not exist: /no/such/dir/mine.json"
        );
        assert!(paths(&vars, None).is_ok());
    }

    #[test]
    fn the_cache_folder_comes_from_the_command_line_then_the_setting_then_the_xdg_default() {
        let vars = [("HOME", "/home/me")];
        let (_folder, settings) = preferences();
        let plain = resolve(&vars, None, None).unwrap();
        assert_eq!(
            plain.cache_dir(&settings).unwrap(),
            Path::new("/home/me/.cache/ax-devil")
        );
        settings
            .update("storage.cache_dir", |_| {
                Some(serde_json::json!("/mnt/big/cache"))
            })
            .unwrap();
        assert_eq!(
            plain.cache_dir(&settings).unwrap(),
            Path::new("/mnt/big/cache")
        );
        let flagged = resolve(&vars, None, Some("/tmp/flag")).unwrap();
        assert_eq!(
            flagged.cache_dir(&settings).unwrap(),
            Path::new("/tmp/flag")
        );
    }
}
