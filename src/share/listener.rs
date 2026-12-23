//! The LAN listener the desktop opens for other machines while a session is shared or Owner remote access is enabled.

use super::{
    Hosting, LinkBase, REMOTE_ENABLED_SETTING, ShareError, config::configured_secret,
    password_link, refuse_development_build,
};
use crate::{
    AppState,
    access::{OwnerPassword, Policy},
    app,
};
use ::sessions::Secret;
use api_types::RemoteAccessState;
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::Duration,
};
use tokio::{sync::Mutex as AsyncMutex, task::JoinHandle};

/// How often the desktop's listener for other machines looks for a shared session.
const LISTENER_POLL: Duration = Duration::from_secs(1);

pub(super) struct Open {
    pub(super) base: LinkBase,
    pub(super) serving: JoinHandle<()>,
}

impl Open {
    /// Stops the serving task and waits for it to drop its listener so an immediate rebind cannot hit `EADDRINUSE`.
    async fn stop(self) {
        self.serving.abort();
        let _ = self.serving.await;
    }
}

/// The listener the desktop opens for other machines while a session is shared or Owner remote access is enabled.
/// It serves the full app; while remote access is off its password is `None`, so only Guest join links are admitted.
pub struct ShareListener {
    address: SocketAddr,
    tls_dir: PathBuf,
    pub(super) state: AppState,
    /// Active Owner password and whether it came from Settings, updated atomically under one lock.
    password: Arc<RwLock<Option<OwnerPassword>>>,
    open: Mutex<Option<Open>>,
    /// Serializes settings reconciliation so concurrent saves always converge on the latest persisted settings.
    reconciling: AsyncMutex<()>,
    /// Held while opening or closing, so the two never overlap.
    changing: AsyncMutex<()>,
    /// Why the last attempt to open failed; cleared by an attempt that succeeds.
    pub(super) problem: Mutex<Option<String>>,
}

impl ShareListener {
    /// A listener for `address` that is closed until a session is shared or remote access is enabled.
    ///
    /// Self-signed TLS material is persisted in `tls_dir` so teammates only accept the certificate once.
    pub fn new(address: SocketAddr, local: &AppState, tls_dir: PathBuf) -> Arc<Self> {
        let password = Arc::new(RwLock::new(None));
        Arc::new(Self {
            address,
            tls_dir,
            state: local.shared_with(Policy::Shared {
                password: Arc::clone(&password),
            }),
            password,
            open: Mutex::new(None),
            reconciling: AsyncMutex::new(()),
            changing: AsyncMutex::new(()),
            problem: Mutex::new(None),
        })
    }

    /// The base of the links while the listener is open.
    pub fn base(&self) -> Option<LinkBase> {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.as_ref().map(|open| open.base.clone())
    }

    fn current_password(&self) -> Option<OwnerPassword> {
        self.password
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn is_remote_enabled(&self) -> bool {
        self.password
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some()
    }

    fn is_configured(&self) -> bool {
        self.password
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .is_some_and(|owner| owner.configured)
    }

    pub(super) fn any_session_shared(&self) -> bool {
        self.state.sessions.has_shared()
    }

    /// Snapshot of the Owner remote-access state for the Sharing panel.
    pub fn remote_access_state(&self) -> RemoteAccessState {
        let active = self.current_password();
        let link = active.as_ref().zip(self.base()).map(|(owner, base)| {
            if owner.configured {
                base.url().to_owned()
            } else {
                password_link(&base, &owner.secret)
            }
        });
        let problem = self
            .problem
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let enabled = active.is_some() && link.is_some();
        RemoteAccessState {
            enabled,
            controllable: true,
            configured: enabled && active.as_ref().is_some_and(|owner| owner.configured),
            link,
            problem,
        }
    }

    /// Reconciles the listener with the latest persisted `remote.enabled` and `remote.password` settings under a
    /// listener-owned lock so concurrent saves cannot apply a stale snapshot. When `startup_changed` is true and
    /// `remote.enabled` is false, configured remote access is disabled; otherwise an already-active listener updates
    /// its password live without requiring `remote.enabled` to be true.
    pub async fn reconcile_settings(self: &Arc<Self>, startup_changed: bool) {
        let _reconciling = self.reconciling.lock().await;
        let settings = self.state.settings.state();
        let enabled = settings
            .resolved(REMOTE_ENABLED_SETTING)
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        if !enabled {
            if startup_changed && self.is_configured() {
                self.disable().await;
                return;
            }
            if !self.is_remote_enabled() {
                return;
            }
            match configured_secret(&settings) {
                Ok(Some(secret)) => {
                    let changed = {
                        let mut guard = self
                            .password
                            .write()
                            .unwrap_or_else(PoisonError::into_inner);
                        let had_different = guard
                            .as_ref()
                            .is_some_and(|existing| !existing.secret.matches(&secret.to_string()));
                        *guard = Some(OwnerPassword {
                            secret,
                            configured: true,
                        });
                        had_different
                    };
                    *self.problem.lock().unwrap_or_else(PoisonError::into_inner) = None;
                    if changed {
                        self.state.sessions.revoke_remote_owners();
                    }
                    self.state.sessions.listing_changed();
                }
                Ok(None) | Err(_) => {
                    if self.is_configured() {
                        self.disable().await;
                    }
                }
            }
            return;
        }
        let secret = match configured_secret(&settings) {
            Ok(Some(secret)) => secret,
            Ok(None) | Err(_) => {
                let message =
                    "Set a valid owner password in Settings to allow remote access on startup.";
                tracing::warn!("{message}");
                let _changing = self.changing.lock().await;
                let was_configured = {
                    let mut guard = self
                        .password
                        .write()
                        .unwrap_or_else(PoisonError::into_inner);
                    let was = guard.as_ref().is_some_and(|owner| owner.configured);
                    if was {
                        *guard = None;
                    }
                    was
                };
                if was_configured {
                    self.state.sessions.revoke_remote_owners();
                    if !self.any_session_shared()
                        && let Some(open) = self.replace_open(None)
                    {
                        open.stop().await;
                    }
                }
                *self.problem.lock().unwrap_or_else(PoisonError::into_inner) =
                    Some(message.to_owned());
                self.state.sessions.listing_changed();
                return;
            }
        };
        match self.ensure_open().await {
            Ok(_) => {
                let changed = {
                    let mut guard = self
                        .password
                        .write()
                        .unwrap_or_else(PoisonError::into_inner);
                    let had_different = guard
                        .as_ref()
                        .is_some_and(|existing| !existing.secret.matches(&secret.to_string()));
                    *guard = Some(OwnerPassword {
                        secret,
                        configured: true,
                    });
                    had_different
                };
                *self.problem.lock().unwrap_or_else(PoisonError::into_inner) = None;
                if changed {
                    self.state.sessions.revoke_remote_owners();
                }
                self.state.sessions.listing_changed();
            }
            Err(error) => {
                tracing::warn!("Remote access could not be enabled: {error}");
                *self
                    .password
                    .write()
                    .unwrap_or_else(PoisonError::into_inner) = None;
                *self.problem.lock().unwrap_or_else(PoisonError::into_inner) =
                    Some(error.to_string());
                self.state.sessions.revoke_remote_owners();
                self.state.sessions.listing_changed();
            }
        }
    }

    /// Enables Owner remote access: opens the listener and uses the configured password from Settings if one is set,
    /// otherwise generates a fresh one-time Owner password.
    pub async fn enable(self: &Arc<Self>) -> RemoteAccessState {
        let configured = configured_secret(&self.state.settings.state())
            .ok()
            .flatten();
        match self.ensure_open().await {
            Ok(_) => {
                let mut guard = self
                    .password
                    .write()
                    .unwrap_or_else(PoisonError::into_inner);
                if let Some(secret) = configured {
                    *guard = Some(OwnerPassword {
                        secret,
                        configured: true,
                    });
                } else if guard.is_none() {
                    *guard = Some(OwnerPassword {
                        secret: Secret::generate(),
                        configured: false,
                    });
                }
                drop(guard);
                *self.problem.lock().unwrap_or_else(PoisonError::into_inner) = None;
                self.state.sessions.listing_changed();
            }
            Err(error) => {
                tracing::warn!("Remote access could not be enabled: {error}");
                *self
                    .password
                    .write()
                    .unwrap_or_else(PoisonError::into_inner) = None;
                *self.problem.lock().unwrap_or_else(PoisonError::into_inner) =
                    Some(error.to_string());
                self.state.sessions.listing_changed();
            }
        }
        self.remote_access_state()
    }

    /// Disables Owner remote access, clearing the password, revoking remote Owner seats, and closing the listener if
    /// no session is shared.
    pub async fn disable(&self) -> RemoteAccessState {
        let _changing = self.changing.lock().await;
        *self
            .password
            .write()
            .unwrap_or_else(PoisonError::into_inner) = None;
        *self.problem.lock().unwrap_or_else(PoisonError::into_inner) = None;
        self.state.sessions.revoke_remote_owners();
        if !self.any_session_shared()
            && let Some(open) = self.replace_open(None)
        {
            open.stop().await;
            tracing::info!("Closed the sharing listener: remote access disabled");
        } else {
            self.state.sessions.listing_changed();
        }
        self.remote_access_state()
    }

    /// Replaces an ad-hoc Owner password with a fresh one, invalidating the previous link and revoking remote Owner
    /// seats. A password configured in Settings is not regenerated here.
    pub async fn regenerate(self: &Arc<Self>) -> RemoteAccessState {
        if !self.is_remote_enabled() {
            return self.enable().await;
        }
        let regenerated = {
            let mut guard = self
                .password
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            match &*guard {
                Some(owner) if owner.configured => false,
                Some(_) => {
                    *guard = Some(OwnerPassword {
                        secret: Secret::generate(),
                        configured: false,
                    });
                    true
                }
                None => false,
            }
        };
        if regenerated {
            self.state.sessions.revoke_remote_owners();
            self.state.sessions.listing_changed();
        }
        self.remote_access_state()
    }

    /// Opens the listener if it is closed, and returns the base of its links. It closes again once no session is
    /// shared and remote access is disabled.
    pub async fn ensure_open(self: &Arc<Self>) -> Result<LinkBase, ShareError> {
        let _changing = self.changing.lock().await;
        if let Some(base) = self.base() {
            return Ok(base);
        }
        refuse_development_build().map_err(|reason| ShareError(reason.to_owned()))?;
        let listener = tokio::net::TcpListener::bind(self.address)
            .await
            .map_err(|error| ShareError(format!("cannot listen on {}: {error}", self.address)))?;
        let bound = listener
            .local_addr()
            .map_err(|error| ShareError(error.to_string()))?;
        let tls_config = super::tls::load_or_generate_self_signed(
            &self.tls_dir,
            Some(super::host_ip_for(bound)),
        )
        .map_err(ShareError)?;
        let tls_listener = super::tls::TlsListener::new(
            listener,
            tls_config,
            Some(super::tls::DEFAULT_MAX_PER_IP_HANDSHAKES),
        )
        .map_err(|error| ShareError(format!("cannot start TLS listener: {error}")))?;
        let base = LinkBase::for_listener(None, bound, true);
        let shared_state = self.state.clone().with_hosting(Hosting::Server {
            base: base.clone(),
            password: Arc::clone(&self.password),
            controller: Some(Arc::downgrade(self)),
        });
        let make_service = super::tls::make_service(app(shared_state));
        let mut stopping = self.state.stopping.clone();
        let serving = tokio::spawn(async move {
            // Its sockets end when the backend stops (see `session::socket`), so this does not wait them out.
            let served =
                axum::serve(tls_listener, make_service).with_graceful_shutdown(async move {
                    let _ = stopping.wait_for(|stopping| *stopping).await;
                });
            if let Err(error) = served.await {
                tracing::error!("The sharing listener stopped: {error}");
            }
        });
        self.replace_open(Some(Open {
            base: base.clone(),
            serving,
        }));
        let this = Arc::clone(self);
        tokio::spawn(async move { this.close_when_empty().await });
        Ok(base)
    }

    /// The sessions service has no end notification, and a session also stops being shared when its owner goes away,
    /// so look.
    async fn close_when_empty(&self) {
        let mut stopping = self.state.stopping.clone();
        loop {
            let stop = tokio::select! {
                () = tokio::time::sleep(LISTENER_POLL) => false,
                _ = stopping.wait_for(|stopping| *stopping) => true,
            };
            if stop {
                return;
            }
            let _changing = self.changing.lock().await;
            if !self.is_remote_enabled() && !self.any_session_shared() {
                if let Some(open) = self.replace_open(None) {
                    open.stop().await;
                    tracing::info!("Closed the sharing listener: no session is shared");
                }
                return;
            }
        }
    }

    /// Opens or closes the listener's place and returns what it held. The session list carries the join links, which
    /// exist while this is open, so it is told.
    pub(super) fn replace_open(&self, open: Option<Open>) -> Option<Open> {
        let before = std::mem::replace(
            &mut *self.open.lock().unwrap_or_else(PoisonError::into_inner),
            open,
        );
        self.state.sessions.listing_changed();
        before
    }
}
