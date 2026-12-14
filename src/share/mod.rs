//! Where other people reach this backend: the base of the links it hands out, the listener the desktop opens for
//! them while a session is shared, and the rule that only a build with the embedded frontend can be reached by a
//! browser from another machine.

use crate::{AppState, access::Policy, app};
use ::sessions::{JoinLink, Secret};
use api_types::{RemoteAccessAction, RemoteAccessRequest, RemoteAccessState};
use axum::{Json, extract::State, http::Uri};
use std::{
    fmt::{self, Write as _},
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::Duration,
};
use tokio::{sync::Mutex as AsyncMutex, task::JoinHandle};

/// The address other machines use to reach a listener, such as `http://192.168.1.20:7340`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkBase(String);

impl LinkBase {
    /// The `--public-url` the operator gave: an `http` or `https` origin, which a reverse proxy may own.
    pub fn parse_public(text: &str) -> Result<Self, String> {
        let uri = text
            .parse::<Uri>()
            .map_err(|error| format!("not a URL: {error}"))?;
        let origin_only = uri.path() == "/" && uri.query().is_none();
        match (uri.scheme_str(), uri.authority()) {
            (Some("http" | "https"), Some(authority)) if origin_only => Ok(Self(format!(
                "{}://{authority}",
                uri.scheme_str().unwrap_or("http")
            ))),
            _ => Err("expected an origin such as https://share.example.com".into()),
        }
    }

    /// The links for a listener bound to `bound`: the `public` URL if there is one, else the address the listener is
    /// bound to, or this machine's LAN address when it is bound to every interface.
    pub fn for_listener(public: Option<Self>, bound: SocketAddr) -> Self {
        public.unwrap_or_else(|| {
            let ip = if bound.ip().is_unspecified() {
                lan_ip().unwrap_or(Ipv4Addr::LOCALHOST.into())
            } else {
                bound.ip()
            };
            Self(format!("http://{}", SocketAddr::new(ip, bound.port())))
        })
    }

    /// Whether links to this base are encrypted on the way.
    pub fn is_https(&self) -> bool {
        self.0.starts_with("https://")
    }

    /// The base with a secret in the fragment, which browsers never send to a server or a proxy.
    pub fn link(&self, fragment: &str) -> String {
        format!("{}/#{fragment}", self.0)
    }

    /// The base without a path or fragment.
    pub fn url(&self) -> &str {
        &self.0
    }
}

/// This machine's address on the network that reaches the internet. A UDP `connect` only picks the route, so nothing
/// is sent.
fn lan_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(8, 8, 8, 8), 80)).ok()?;
    socket.local_addr().ok().map(|address| address.ip())
}

/// Development builds serve no frontend, so a browser on another machine would get nothing from them.
pub fn refuse_development_build() -> Result<(), &'static str> {
    if cfg!(feature = "embed-assets") {
        Ok(())
    } else {
        Err("this development build serves no frontend; run `make build` for the release build")
    }
}

/// Why the listener for other machines could not be opened.
#[derive(Debug)]
pub struct ShareError(String);

impl fmt::Display for ShareError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ShareError {}

/// How often the desktop's listener for other machines looks for a shared session.
const LISTENER_POLL: Duration = Duration::from_secs(1);

/// Where the links of this backend's sessions point.
pub enum Hosting {
    /// Nobody else can reach this backend, so its sessions have no join link.
    None,
    /// The desktop backend: a listener opened when a session is shared or remote access is enabled, and closed once
    /// neither holds.
    Lan(Arc<ShareListener>),
    /// A server other machines already reach at this base.
    Server {
        /// The origin other machines use.
        base: LinkBase,
        /// The server password, used to build the Owner link.
        password: Arc<RwLock<Option<Secret>>>,
    },
}

impl Hosting {
    /// Makes the backend reachable before a session announces its link; a failure only costs the join link.
    pub(crate) async fn open(&self) {
        if let Self::Lan(listener) = self {
            let failure = listener.ensure_open().await.err().map(|error| {
                tracing::warn!("Sessions cannot be shared with other machines: {error}");
                error.to_string()
            });
            *listener
                .problem
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = failure;
            // The session list says why there is no link.
            listener.state.sessions.listing_changed();
        }
    }

    /// Why sessions have no join link, when the listener other machines reach could not be opened.
    pub(crate) fn link_problem(&self) -> Option<String> {
        match self {
            Self::Lan(listener) => listener
                .problem
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
            Self::None | Self::Server { .. } => None,
        }
    }

    /// The URL that admits its holder to the session `link` opens, if other machines can reach this backend.
    pub(crate) fn join_url(&self, link: &JoinLink) -> Option<String> {
        let base = match self {
            Self::None => return None,
            Self::Lan(listener) => listener.base()?,
            Self::Server { base, .. } => base.clone(),
        };
        Some(base.link(&format!("join={link}")))
    }

    /// Whether other machines can open this backend as Owner, and the link to give them.
    pub(crate) fn remote_access(&self) -> RemoteAccessState {
        match self {
            Self::None => RemoteAccessState {
                enabled: false,
                controllable: false,
                link: None,
                problem: None,
            },
            Self::Lan(listener) => listener.remote_access_state(),
            Self::Server { base, password } => {
                let secret = password
                    .read()
                    .unwrap_or_else(PoisonError::into_inner)
                    .clone();
                RemoteAccessState {
                    enabled: secret.is_some(),
                    controllable: false,
                    link: secret.map(|secret| password_link(base, &secret)),
                    problem: None,
                }
            }
        }
    }

    /// Applies a remote-access toggle or regeneration when this backend controls its own LAN listener.
    pub(crate) async fn set_remote_access(&self, action: RemoteAccessAction) -> RemoteAccessState {
        match self {
            Self::Lan(listener) => match action {
                RemoteAccessAction::Enable => listener.enable().await,
                RemoteAccessAction::Disable => listener.disable().await,
                RemoteAccessAction::Regenerate => listener.regenerate().await,
            },
            Self::None | Self::Server { .. } => self.remote_access(),
        }
    }
}

/// Builds an Owner `#password=` link with the password percent-encoded so `decodeURIComponent` in the frontend
/// recovers the exact configured password (including `%`, `#`, `&`, and spaces).
fn password_link(base: &LinkBase, secret: &Secret) -> String {
    let raw = secret.to_string();
    let mut encoded = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    base.link(&format!("password={encoded}"))
}

/// `GET /api/remote-access`.
pub(crate) async fn get_remote_access(State(state): State<AppState>) -> Json<RemoteAccessState> {
    Json(state.hosting.remote_access())
}

/// `POST /api/remote-access`.
pub(crate) async fn set_remote_access(
    State(state): State<AppState>,
    Json(request): Json<RemoteAccessRequest>,
) -> Json<RemoteAccessState> {
    Json(state.hosting.set_remote_access(request.action).await)
}

struct Open {
    base: LinkBase,
    serving: JoinHandle<()>,
}

/// The listener the desktop opens for other machines while a session is shared or Owner remote access is enabled.
/// It serves the full app; while remote access is off its password is `None`, so only Guest join links are admitted.
pub struct ShareListener {
    address: SocketAddr,
    state: AppState,
    password: Arc<RwLock<Option<Secret>>>,
    open: Mutex<Option<Open>>,
    /// Held while opening or closing, so the two never overlap.
    changing: AsyncMutex<()>,
    /// Why the last attempt to open failed; cleared by an attempt that succeeds.
    problem: Mutex<Option<String>>,
}

impl ShareListener {
    /// A listener for `address` that is closed until a session is shared or remote access is enabled.
    pub fn new(address: SocketAddr, local: &AppState) -> Arc<Self> {
        let password = Arc::new(RwLock::new(None));
        Arc::new(Self {
            address,
            state: local.shared_with(Policy::Shared {
                password: Arc::clone(&password),
            }),
            password,
            open: Mutex::new(None),
            changing: AsyncMutex::new(()),
            problem: Mutex::new(None),
        })
    }

    /// The base of the links while the listener is open.
    pub fn base(&self) -> Option<LinkBase> {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.as_ref().map(|open| open.base.clone())
    }

    fn current_password(&self) -> Option<Secret> {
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

    fn any_session_shared(&self) -> bool {
        self.state.sessions.has_shared()
    }

    /// Snapshot of the Owner remote-access state for the Sharing panel.
    pub fn remote_access_state(&self) -> RemoteAccessState {
        let secret = self.current_password();
        let link = secret
            .as_ref()
            .zip(self.base())
            .map(|(secret, base)| password_link(&base, secret));
        let problem = self
            .problem
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        RemoteAccessState {
            enabled: secret.is_some() && link.is_some(),
            controllable: true,
            link,
            problem,
        }
    }

    /// Enables Owner remote access: opens the listener and generates a fresh Owner password if none is active.
    pub async fn enable(self: &Arc<Self>) -> RemoteAccessState {
        match self.ensure_open().await {
            Ok(_) => {
                let mut guard = self
                    .password
                    .write()
                    .unwrap_or_else(PoisonError::into_inner);
                if guard.is_none() {
                    *guard = Some(Secret::generate());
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
            open.serving.abort();
            tracing::info!("Closed the sharing listener: remote access disabled");
        } else {
            self.state.sessions.listing_changed();
        }
        self.remote_access_state()
    }

    /// Replaces the Owner password with a fresh one, invalidating the previous link and revoking remote Owner seats.
    pub async fn regenerate(self: &Arc<Self>) -> RemoteAccessState {
        if !self.is_remote_enabled() {
            return self.enable().await;
        }
        *self
            .password
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Some(Secret::generate());
        self.state.sessions.revoke_remote_owners();
        self.state.sessions.listing_changed();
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
        let base = LinkBase::for_listener(None, bound);
        if !base.is_https() {
            tracing::warn!(
                "Sharing plain HTTP on {bound}: what is shown crosses the network unencrypted. \
                 Use a trusted network."
            );
        }
        let shared_state = self.state.clone().with_hosting(Hosting::Server {
            base: base.clone(),
            password: Arc::clone(&self.password),
        });
        let app = app(shared_state).into_make_service_with_connect_info::<SocketAddr>();
        let mut stopping = self.state.stopping.clone();
        let serving = tokio::spawn(async move {
            // Its sockets end when the backend stops (see `session::socket`), so this does not wait them out.
            let served = axum::serve(listener, app).with_graceful_shutdown(async move {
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
                    open.serving.abort();
                    tracing::info!("Closed the sharing listener: no session is shared");
                }
                return;
            }
        }
    }

    /// Opens or closes the listener's place and returns what it held. The session list carries the join links, which
    /// exist while this is open, so it is told.
    fn replace_open(&self, open: Option<Open>) -> Option<Open> {
        let before = std::mem::replace(
            &mut *self.open.lock().unwrap_or_else(PoisonError::into_inner),
            open,
        );
        self.state.sessions.listing_changed();
        before
    }
}

#[cfg(test)]
mod tests;
