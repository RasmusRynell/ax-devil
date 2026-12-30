//! The `ax-devil serve` subcommand: runs the app as a password-protected server for other machines, with built-in
//! native HTTPS (custom PEM certificate or persistent per-machine self-signed certificate) so browsers get a Secure
//! Context and WebCodecs without an external reverse proxy.

use super::{
    announce,
    services::{Interrupt, Services},
    start_error::StartError,
};
use crate::paths::{self, Paths};
use ax_devil::{
    access::{Limits, Policy},
    app,
    plugins::Plugins,
    share::{self, Hosting, LinkBase},
};
use clap::Args;
use sessions::Secret;
use std::{
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    process::ExitCode,
    sync::Arc,
};

/// The environment variable that sets the server password for `serve`: printable ASCII without spaces, because a
/// browser can send nothing else in a header. Unset or empty, a random password is generated.
const PASSWORD_VARIABLE: &str = "AX_DEVIL_SERVER_PASSWORD";

#[derive(Args)]
pub(super) struct ServeArgs {
    /// The address to listen on.
    #[arg(long, default_value = "127.0.0.1")]
    bind: IpAddr,
    /// The port to listen on; 0 picks a free one.
    #[arg(long, default_value_t = 7340)]
    port: u16,
    /// The address other machines use to reach this server, when a reverse proxy sits in front of it.
    #[arg(long, value_name = "URL", value_parser = LinkBase::parse_public)]
    public_url: Option<LinkBase>,
    /// Count open connections for the whole server only, not per client address: every client of a reverse proxy
    /// has the proxy's address.
    #[arg(long)]
    behind_proxy: bool,
    /// Serve HTTPS directly without an external proxy (uses --tls-cert/--tls-key if given, else a persistent
    /// self-signed certificate). Automatic off loopback unless --public-url or --behind-proxy is set.
    #[arg(long, conflicts_with = "no_tls")]
    tls: bool,
    /// Serve plain HTTP even when binding a non-loopback address (for use behind an external TLS reverse proxy).
    #[arg(long, conflicts_with_all = ["tls", "tls_cert", "tls_key"])]
    no_tls: bool,
    /// Path to a PEM-encoded TLS certificate chain file (requires --tls-key).
    #[arg(long, value_name = "PATH", requires = "tls_key")]
    tls_cert: Option<PathBuf>,
    /// Path to a PEM-encoded TLS private key file (requires --tls-cert).
    #[arg(long, value_name = "PATH", requires = "tls_cert")]
    tls_key: Option<PathBuf>,
}

impl ServeArgs {
    fn native_tls(&self, bound: SocketAddr) -> bool {
        self.tls
            || self.tls_cert.is_some()
            || (!self.no_tls
                && !self.behind_proxy
                && self.public_url.is_none()
                && !bound.ip().is_loopback())
    }
}

/// A reverse proxy may encrypt the public link even when the listener itself speaks HTTP.
fn warn_plain_http(bound: SocketAddr, base: &LinkBase) -> bool {
    !bound.ip().is_loopback() && !base.is_https()
}

/// Runs the server for other machines; protected by `AX_DEVIL_SERVER_PASSWORD` or a generated one.
pub(super) async fn run(
    paths: &Paths,
    args: ServeArgs,
    plugins: Arc<Plugins>,
    interrupt: &Interrupt,
) -> Result<ExitCode, StartError> {
    share::refuse_development_build().map_err(StartError::Fixed)?;
    let services = Services::start(paths, plugins, None, interrupt)?;
    let chosen = std::env::var(PASSWORD_VARIABLE)
        .ok()
        .filter(|text| !text.is_empty());
    let generated = chosen.is_none();
    let password = match chosen {
        Some(text) => Secret::chosen(text)
            .map_err(|_| StartError::Fixed("AX_DEVIL_SERVER_PASSWORD must use printable ASCII characters without spaces (! to ~), and not be empty."))?,
        None => Secret::generate(),
    };
    let address = SocketAddr::from((args.bind, args.port));
    let listener = tokio::net::TcpListener::bind(address)
        .await
        .map_err(|error| StartError::Listen {
            address,
            kind: error.kind(),
        })?;
    let bound = listener.local_addr()?;
    let use_tls = args.native_tls(bound);
    let tls_config = if use_tls {
        let config = match (&args.tls_cert, &args.tls_key) {
            (Some(cert), Some(key)) => {
                share::tls::load_pem_files(cert, key).map_err(StartError::Tls)?
            }
            _ => {
                let dir = paths::tls_dir().map_err(StartError::Paths)?;
                share::tls::load_or_generate_self_signed(&dir, Some(share::host_ip_for(bound)))
                    .map_err(StartError::Tls)?
            }
        };
        Some(config)
    } else {
        None
    };
    let base = LinkBase::for_listener(args.public_url, bound, use_tls);
    if warn_plain_http(bound, &base) {
        tracing::warn!(
            "Serving plain HTTP on {bound}: the password and everything shown cross the network unencrypted. \
             Use a trusted network, remove --no-tls, or put a TLS reverse proxy in front with --public-url https://..."
        );
    }
    announce(&if generated {
        vec![
            format!("ax-devil server password: {password}"),
            format!("ax-devil: {}", base.link(&format!("password={password}"))),
        ]
    } else {
        vec![format!("ax-devil: {}", base.url())]
    });
    let limits = if args.behind_proxy {
        Limits::behind_proxy()
    } else {
        Limits::default()
    };
    let password = Arc::new(std::sync::RwLock::new(Some(
        ax_devil::access::OwnerPassword {
            secret: password,
            configured: false,
        },
    )));
    let state = services
        .state(Policy::Shared {
            password: Arc::clone(&password),
        })
        .with_limits(limits)
        .with_hosting(Hosting::Server {
            base,
            password,
            controller: None,
        });
    if let Some(tls_config) = tls_config {
        let per_ip = (!args.behind_proxy).then_some(share::tls::DEFAULT_MAX_PER_IP_HANDSHAKES);
        let tls_listener = share::tls::TlsListener::new(listener, tls_config, per_ip)?;
        services.serve_tls(tls_listener, app(state)).await?;
    } else {
        services.serve(listener, app(state)).await?;
    }
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::{Command, tests::parse};

    #[test]
    fn off_loopback_defaults_to_tls_and_warns_only_for_plain_public_links() {
        // A specific documentation address keeps link generation independent of the host's network.
        let public = "192.0.2.1";
        for (bind, options, tls, warn) in [
            ("127.0.0.1", &[][..], false, false),
            (public, &[], true, false),
            (public, &["--no-tls"], false, true),
            (public, &["--behind-proxy"], false, true),
            (public, &["--behind-proxy", "--tls"], true, false),
            (
                public,
                &["--public-url", "https://share.example"],
                false,
                false,
            ),
            (
                public,
                &["--public-url", "http://share.example"],
                false,
                true,
            ),
        ] {
            let mut args = vec!["serve", "--bind", bind];
            args.extend_from_slice(options);
            let Some(Command::Serve(serve)) = parse(&args).unwrap().command else {
                panic!("expected serve");
            };
            let bound = SocketAddr::new(serve.bind, serve.port);
            let native = serve.native_tls(bound);
            let base = LinkBase::for_listener(serve.public_url, bound, native);
            assert_eq!(
                (native, warn_plain_http(bound, &base)),
                (tls, warn),
                "{args:?}"
            );
        }
    }
}
