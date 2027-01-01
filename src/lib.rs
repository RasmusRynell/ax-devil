//! The ax-devil backend: HTTP routes for the frontend and, in release builds, the embedded frontend itself.

pub mod access;
pub mod desktop;
pub mod disk_cache;
pub mod exports;
pub mod gop_cache;
pub mod plugins;
mod prepare;
pub mod render_host;
mod routes;
pub mod runtime;
pub mod session;
pub mod share;
mod shortcut_commands;
#[cfg(test)]
mod test_support;
mod thumbnails;
pub mod video_cache;
pub mod video_sources;

use access::{ConnectionGate, Limits, Policy, Principal};
use api_types::{
    AppInfo, Audience, ErrorWire, SHELL_API, SettingsFile, SettingsPatch, SettingsState,
    api_version, project,
};
use axum::{
    Json, Router,
    extract::{FromRef, State},
    http::StatusCode,
    middleware::from_fn,
};
#[cfg(feature = "embed-assets")]
use axum::{
    http::{Uri, header},
    response::{IntoResponse, Response},
};
use catalogs::Library;
use foundation::{ErrorCode, Location, UserError};
use overlays::OverlayService;
use routes::Listener;
use scene_store::TrackRegistry;
use session::{GRACE, LaunchQueue, Sessions, WorkspaceFiles, WorkspaceStorage};
use sessions::session::{OnRuntime, poll_sources};
use share::Hosting;
use std::{path::Path, sync::Arc, time::Duration};
use tokio::{sync::watch, time::MissedTickBehavior};

#[cfg(feature = "embed-assets")]
#[derive(rust_embed::RustEmbed)]
#[folder = "frontend/dist/"]
// The frontend build creates the folder; checks that compile without it serve nothing.
#[allow_missing = true]
struct Assets;

/// How often the user's catalog folder is looked at. A saved catalog reaches a lane after two of these, the second
/// being the one that found it unchanged.
const CATALOG_POLL: Duration = Duration::from_millis(500);

/// What every route can reach: the services it is an adapter over, who is asking, the socket limits, and the sessions.
#[derive(Clone)]
pub struct AppState {
    /// The settings service; every Owner reads and writes every row.
    pub settings: Arc<settings::Settings>,
    /// The log file this backend writes, when it writes one; see [`AppState::with_log_file`].
    log_file: Option<std::path::PathBuf>,
    /// The decoders and playlist resolvers the app knows, and the plugins that provide them.
    pub plugins: Arc<plugins::Plugins>,
    /// The open videos, which the playback socket draws its viewers from.
    pub videos: Arc<video_sources::VideoSources>,
    /// The cached first pictures of videos.
    pub(crate) thumbnails: Arc<thumbnails::Thumbnails>,
    /// The cache folder this backend runs with, which Clear Cache empties.
    pub(crate) cache_dir: Arc<Path>,
    /// Opens the overlays of viewers.
    pub overlays: Arc<OverlayService>,
    /// Readies the next playlist entry's caches while a viewer plays the one before it.
    pub(crate) preparer: Arc<prepare::Preparer>,
    /// The live camera pipelines, which the playback socket serves live streams from.
    pub live: Arc<live::LiveSources>,
    /// The network scan and what it found.
    pub network: Arc<live::network::Network>,
    /// The snapshots and login checks the sidebar asked cameras for.
    pub glances: Arc<live::glance::Glances>,
    /// Runs the backend's one export at a time.
    pub exports: Arc<exports::ExportService>,
    /// The render catalogs, listed to every viewer and served on request; see [`AppState::with_catalogs`].
    pub catalogs: Arc<Library>,
    /// Turns true when the backend is stopping: long-lived connections, such as the playback and session sockets,
    /// end.
    pub stopping: watch::Receiver<bool>,
    /// How this listener decides who is asking.
    pub policy: Arc<Policy>,
    /// Counts the open sockets.
    pub gate: Arc<ConnectionGate>,
    /// Every session this backend holds, whichever listener its socket arrives on.
    pub sessions: Sessions,
    /// Playlist items resolved by the resolve route and waiting for `addResolved`.
    pub staged: Arc<routes::resolve::Staged>,
    /// Items the first Local session takes when it starts.
    launch: Arc<LaunchQueue>,
    /// Opens, saves and recovers the workspaces of the sessions; see [`AppState::with_files`].
    files: Arc<WorkspaceFiles>,
    /// Where the join links of the sessions point.
    hosting: Arc<Hosting>,
}

impl AppState {
    /// State for one listener with the default socket limits, no launch items and no join links. Decoded overlay
    /// tracks are cached under `cache_dir`. Must be created inside a Tokio runtime, which resolves the sessions'
    /// items.
    pub fn new(
        settings: Arc<settings::Settings>,
        policy: Policy,
        videos: Arc<video_sources::VideoSources>,
        stopping: watch::Receiver<bool>,
        plugins: Arc<plugins::Plugins>,
        cache_dir: &Path,
    ) -> Self {
        let runtime = tokio::runtime::Handle::current();
        let catalogs = Library::built_in();
        let tracks = TrackRegistry::new(plugins.set().decoder_lookup(), Some(cache_dir))
            .with_derivers(plugins.set().deriver_lookup());
        let limits = match policy {
            // Every client of the Local listener is this machine, so a per-address cap would only limit the person
            // using it: all their windows and viewers share one address.
            Policy::Local(_) => Limits::behind_proxy(),
            Policy::Shared { .. } => Limits::default(),
        };
        let cameras = Arc::clone(&settings);
        let environment = Arc::new(workspace::Environment::of_process);
        let checks = Arc::clone(&videos);
        let sessions = Sessions::new(
            GRACE,
            Arc::new(OnRuntime {
                runtime,
                handlers: plugins.set(),
                environment,
                opens: Arc::new(move |video, cancel| checks.check(video, cancel)),
            }),
        );
        tokio::spawn(poll_sources(sessions.clone(), stopping.clone()));
        let overlays = Arc::new(OverlayService::new(tracks));
        Self {
            settings,
            preparer: Arc::new(prepare::Preparer::new(
                Arc::clone(&videos),
                Arc::clone(&overlays),
                stopping.clone(),
            )),
            overlays,
            live: Arc::new(live::LiveSources::cameras(cameras)),
            network: live::network::Network::new(),
            glances: Arc::default(),
            exports: Arc::new(exports::ExportService::electron()),
            catalogs: Arc::new(catalogs),
            sessions,
            thumbnails: Arc::new(thumbnails::Thumbnails::new(
                cache_dir.join(thumbnails::FOLDER),
            )),
            cache_dir: cache_dir.into(),
            plugins,
            videos,
            stopping,
            log_file: None,
            policy: Arc::new(policy),
            gate: Arc::new(ConnectionGate::new(limits)),
            staged: Arc::default(),
            launch: Arc::new(LaunchQueue::default()),
            files: Arc::new(WorkspaceFiles::new(None)),
            hosting: Arc::new(Hosting::None),
        }
    }

    /// The same state serving live streams from `live`.
    #[must_use]
    pub fn with_live(mut self, live: Arc<live::LiveSources>) -> Self {
        self.live = live;
        self
    }

    /// The same state scanning and reporting through `network`.
    #[must_use]
    pub fn with_network(mut self, network: Arc<live::network::Network>) -> Self {
        self.network = network;
        self
    }

    /// The same state with these socket limits.
    #[must_use]
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.gate = Arc::new(ConnectionGate::new(limits));
        self
    }

    /// The same state with `launch` as what the first Local session starts from.
    #[must_use]
    pub fn with_launch(mut self, launch: Arc<LaunchQueue>) -> Self {
        self.launch = launch;
        self
    }

    /// The same state with `files` running every session's workspace files. The default keeps no recovery copies and
    /// no recent workspaces.
    #[must_use]
    pub fn with_files(mut self, files: Arc<WorkspaceFiles>) -> Self {
        self.files = files;
        self
    }

    /// The same state keeping recovery copies and recent workspaces in `storage`.
    #[must_use]
    pub fn with_workspace_storage(self, storage: WorkspaceStorage) -> Self {
        self.with_files(Arc::new(WorkspaceFiles::new(Some(storage))))
    }

    /// The same state telling a caller who may see this machine's files that its log is written to `file`.
    #[must_use]
    pub fn with_log_file(mut self, file: std::path::PathBuf) -> Self {
        self.log_file = Some(file);
        self
    }

    /// The same state serving `catalogs`, whose folder is polled until the backend stops. Must be called inside a
    /// Tokio runtime.
    #[must_use]
    pub fn with_catalogs(mut self, catalogs: Library) -> Self {
        let polled = catalogs.clone();
        let mut stopping = self.stopping.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(CATALOG_POLL);
            tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = tick.tick() => {
                        let library = polled.clone();
                        // Reading the folder blocks.
                        let _ = tokio::task::spawn_blocking(move || library.rescan()).await;
                    }
                    () = async { let _ = stopping.wait_for(|stopping| *stopping).await; } => return,
                }
            }
        });
        self.catalogs = Arc::new(catalogs);
        self
    }

    /// The same state with join links pointing at `hosting`.
    #[must_use]
    pub fn with_hosting(mut self, hosting: Hosting) -> Self {
        self.hosting = Arc::new(hosting);
        self
    }

    /// State for another listener of this backend: the same settings and sessions, its own policy and limits, and no
    /// join links of its own.
    pub fn shared_with(&self, policy: Policy) -> Self {
        Self {
            policy: Arc::new(policy),
            gate: Arc::new(ConnectionGate::new(Limits::default())),
            hosting: Arc::new(Hosting::None),
            ..self.clone()
        }
    }
}

impl FromRef<AppState> for Arc<Policy> {
    fn from_ref(state: &AppState) -> Self {
        Arc::clone(&state.policy)
    }
}

/// Builds the backend's routes. The Local policy answers only pages this backend served.
pub fn app(state: AppState) -> Router {
    let (listener, local) = match *state.policy {
        Policy::Local(_) => (Listener::Local, true),
        Policy::Shared { .. } => (Listener::Server, false),
    };
    let mut router = routes::mount(listener, state);
    if local {
        router = router.layer(from_fn(access::local_guard));
    }
    // Outermost, so refusals carry the headers too.
    router.layer(axum::middleware::from_fn_with_state(
        local,
        access::security_headers,
    ))
}

/// What an Owner reads of `state`: every value, shortcut, and resolved reference.
/// The one place that decides it, for a read and for the reply to a save.
fn snapshot(
    settings: &settings::Settings,
    log_file: Option<&Path>,
    state: &settings::State,
    commands: &[settings::shortcuts::Command],
) -> SettingsState {
    SettingsState {
        revision: state.revision(),
        values: state.values(),
        recovered: Some(state.recovered()).filter(|keys| !keys.is_empty()),
        recovered_shortcuts: Some(state.recovered_shortcuts(commands))
            .filter(|keys| !keys.is_empty()),
        resolved: Some(state.references()).filter(|resolved| !resolved.is_empty()),
        file: Some(SettingsFile {
            path: settings.path().display().to_string(),
            version: state.version(),
            log: log_file.map(|file| file.display().to_string()),
        }),
        shortcuts: state.shortcuts(commands),
    }
}

pub(crate) async fn get_settings(
    State(AppState {
        settings,
        log_file,
        plugins,
        ..
    }): State<AppState>,
) -> Json<SettingsState> {
    Json(snapshot(
        &settings,
        log_file.as_deref(),
        &settings.state(),
        &shortcut_commands::of(&plugins),
    ))
}

/// Applies a patch to the keys it names, in the order writes arrive; a rejected or unsaved patch leaves the stored
/// state as it was.
pub(crate) async fn patch_settings(
    State(AppState {
        settings,
        catalogs: library,
        log_file,
        plugins,
        hosting,
        ..
    }): State<AppState>,
    Json(body): Json<SettingsPatch>,
) -> Result<Json<SettingsState>, Failure> {
    let patch = settings::Patch {
        set: body.set.unwrap_or_default(),
        reset: body.reset.unwrap_or_default().into_iter().collect(),
        shortcuts_set: body.shortcuts_set.unwrap_or_default(),
        shortcuts_reset: body
            .shortcuts_reset
            .unwrap_or_default()
            .into_iter()
            .collect(),
    };
    let startup_changed = patch.set.contains_key(share::REMOTE_ENABLED_SETTING)
        || patch.reset.contains(share::REMOTE_ENABLED_SETTING);
    let password_changed = patch.set.contains_key(share::REMOTE_PASSWORD_SETTING)
        || patch.reset.contains(share::REMOTE_PASSWORD_SETTING);
    let commands = shortcut_commands::of(&plugins);
    // The file write blocks, so it stays off the async workers.
    let saved = tokio::task::spawn_blocking(move || {
        // The default catalog is checked under the lock that writes it, against the value stored by then, so a
        // catalog deleted meanwhile (which resets the default under the same lock) is not stored again.
        settings
            .patch_if(&patch, &commands, |current| {
                refuse_unscannable_range(&patch)?;
                share::validate_settings_patch(current, &patch)?;
                let stored = current.resolved(catalogs::DEFAULT_SETTING);
                match routes::catalogs::default_refusal(
                    &library,
                    stored.as_ref(),
                    &patch.set,
                    body.catalog_revision,
                ) {
                    Some(reason) => Err(settings::Error {
                        location: catalogs::DEFAULT_SETTING.to_owned(),
                        reason,
                        invalid: true,
                    }),
                    None => Ok(()),
                }
            })
            .map(|state| snapshot(&settings, log_file.as_deref(), &state, &commands))
    })
    .await
    .map_err(|error| {
        failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "settings",
            error.to_string(),
        )
    })?;
    let view = saved.map_err(|error| {
        let status = if error.invalid {
            StatusCode::UNPROCESSABLE_ENTITY
        } else {
            tracing::error!("Cannot save settings: {error}");
            StatusCode::INTERNAL_SERVER_ERROR
        };
        failure(status, &error.location, error.reason)
    })?;
    if startup_changed || password_changed {
        hosting.reconcile_settings(startup_changed).await;
    }
    Ok(Json(view))
}

/// Refuses a patch whose `scan.range` could not be scanned. A `$NAME` reference is checked as the variable holds the
/// value now, as the scan will read it. Blank is the local network.
fn refuse_unscannable_range(patch: &settings::Patch) -> Result<(), settings::Error> {
    let Some(serde_json::Value::String(range)) = patch.set.get("scan.range") else {
        return Ok(());
    };
    let text = match settings::reference(range) {
        None => range.clone(),
        Some(name) => std::env::var(name).unwrap_or_default(),
    };
    if text.trim().is_empty() {
        return Ok(());
    }
    live::Targets::parse(&text)
        .map(drop)
        .map_err(|error| settings::Error {
            location: "scan.range".to_owned(),
            reason: error.detail().to_owned(),
            invalid: true,
        })
}

/// A failed request: the status and the error as the host sees it. Every route that fails answers this shape.
pub(crate) type Failure = (StatusCode, Json<ErrorWire>);

/// The failure `error` under `status`, as the host sees it.
fn failed(status: StatusCode, error: UserError) -> Failure {
    (status, Json(project(&error, Audience::HOST)))
}

/// The code of a failure by its status: a refused caller is `Forbidden`, any other client fault `InvalidRequest`, and
/// the rest `Internal`.
fn code_of(status: StatusCode) -> ErrorCode {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => ErrorCode::Forbidden,
        status if status.is_client_error() => ErrorCode::InvalidRequest,
        _ => ErrorCode::Internal,
    }
}

/// The failure `reason` about `location`, a setting key or a field.
pub(crate) fn failure(status: StatusCode, location: &str, reason: String) -> Failure {
    failed(
        status,
        UserError::new(code_of(status), reason).at(Location::field(location)),
    )
}

/// The failure `reason` about no particular field.
pub(crate) fn rejected(status: StatusCode, reason: String) -> Failure {
    failed(status, UserError::new(code_of(status), reason))
}

pub(crate) async fn info(principal: Principal, State(state): State<AppState>) -> Json<AppInfo> {
    Json(AppInfo {
        app: "ax-devil".into(),
        api: api_version().into(),
        version: env!("CARGO_PKG_VERSION").into(),
        development: !cfg!(feature = "embed-assets"),
        pid: std::process::id(),
        shell: SHELL_API,
        owner: principal.is_owner(),
        config_identity: principal
            .is_owner()
            .then(|| state.settings.identity())
            .flatten(),
    })
}

#[cfg(feature = "embed-assets")]
pub(crate) async fn asset(uri: Uri, headers: axum::http::HeaderMap) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let Some(file) = Assets::get(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let etag = format!("\"{}\"", foundation::hex(&file.metadata.sha256_hash()));
    let cache_control = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == etag)
    {
        return (
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, etag.as_str()),
                (header::CACHE_CONTROL, cache_control),
            ],
        )
            .into_response();
    }
    let body = match file.data {
        std::borrow::Cow::Borrowed(bytes) => axum::body::Body::from(bytes),
        std::borrow::Cow::Owned(bytes) => axum::body::Body::from(bytes),
    };
    (
        [
            (
                header::CONTENT_TYPE,
                mime_guess::from_path(path).first_or_octet_stream().as_ref(),
            ),
            (header::ETAG, etag.as_str()),
            (header::CACHE_CONTROL, cache_control),
        ],
        body,
    )
        .into_response()
}

#[cfg(test)]
mod tests;
