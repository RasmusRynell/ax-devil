//! Where other people reach this backend: the base of the links it hands out, the listener the desktop opens for
//! them while a session is shared, and the rule that only a build with the embedded frontend can be reached by a
//! browser from another machine.

mod config;
mod listener;
pub mod tls;

pub(crate) use config::validate_settings_patch;
pub use config::{REMOTE_ENABLED_SETTING, REMOTE_PASSWORD_SETTING};
#[cfg(test)]
use listener::Open;
pub use listener::ShareListener;

use crate::{AppState, access::OwnerPassword};
use ::sessions::{JoinLink, Secret};
use api_types::{RemoteAccessAction, RemoteAccessRequest, RemoteAccessState};
use axum::{Json, extract::State, http::Uri};
use std::{
    fmt::{self, Write as _},
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::{Arc, PoisonError, RwLock, Weak},
};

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
    pub fn for_listener(public: Option<Self>, bound: SocketAddr, https: bool) -> Self {
        public.unwrap_or_else(|| {
            let ip = host_ip_for(bound);
            let scheme = if https { "https" } else { "http" };
            Self(format!("{scheme}://{}", SocketAddr::new(ip, bound.port())))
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

/// The routable host IP to advertise (and embed in self-signed TLS SANs) for a listener bound to `bound`.
pub fn host_ip_for(bound: SocketAddr) -> IpAddr {
    if bound.ip().is_unspecified() {
        lan_ip().unwrap_or(Ipv4Addr::LOCALHOST.into())
    } else {
        bound.ip()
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
        /// The server password and whether it came from Settings, read atomically under one lock.
        password: Arc<RwLock<Option<OwnerPassword>>>,
        /// The desktop listener that owns this server when it was opened by [`ShareListener`], so settings changes
        /// saved by a remote Owner update the listener live.
        controller: Option<Weak<ShareListener>>,
    },
}

impl Hosting {
    /// Reconciles the controlling LAN listener with the latest persisted `remote.enabled` and `remote.password`
    /// settings.
    pub(crate) async fn reconcile_settings(&self, startup_changed: bool) {
        match self {
            Self::Lan(listener) => listener.reconcile_settings(startup_changed).await,
            Self::Server {
                controller: Some(controller),
                ..
            } => {
                if let Some(listener) = controller.upgrade() {
                    listener.reconcile_settings(startup_changed).await;
                }
            }
            Self::None | Self::Server { .. } => {}
        }
    }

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
                configured: false,
                link: None,
                problem: None,
            },
            Self::Lan(listener) => listener.remote_access_state(),
            Self::Server { base, password, .. } => {
                let active = password
                    .read()
                    .unwrap_or_else(PoisonError::into_inner)
                    .clone();
                RemoteAccessState {
                    enabled: active.is_some(),
                    controllable: false,
                    configured: active.as_ref().is_some_and(|owner| owner.configured),
                    link: active.map(|owner| {
                        if owner.configured {
                            base.url().to_owned()
                        } else {
                            password_link(base, &owner.secret)
                        }
                    }),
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

#[cfg(test)]
mod tests;
