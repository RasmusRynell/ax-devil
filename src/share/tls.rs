//! Native HTTPS support for direct sharing without an external reverse proxy.
//!
//! Provides PEM certificate loading, persistent per-machine self-signed certificate generation, and [`TlsListener`],
//! an [`axum::serve::Listener`] that performs TLS handshakes concurrently with a bounded semaphore and timeout so a
//! stalled client can never block other viewers from connecting.

use std::{
    collections::HashMap,
    fs,
    io::{self, Write as _},
    net::{IpAddr, SocketAddr},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use rcgen::{
    CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, SanType,
};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Semaphore, mpsc},
};
use tokio_rustls::{TlsAcceptor, server::TlsStream};

/// Maximum time a client has to complete the TLS handshake before the socket is dropped.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum number of TLS handshakes running concurrently so a handshake flood cannot exhaust file descriptors.
const MAX_CONCURRENT_HANDSHAKES: usize = 256;

/// Default maximum in-flight TLS handshakes per client IP so one stalled peer cannot starve the global handshake pool.
pub const DEFAULT_MAX_PER_IP_HANDSHAKES: usize = 16;

/// Buffer of completed TLS connections waiting for `axum::serve` to pick them up.
const READY_QUEUE_CAPACITY: usize = 256;

/// Validity period of generated self-signed certificates (under Apple/Chromium's 398-day maximum).
const SELF_SIGNED_VALIDITY: Duration = Duration::from_secs(365 * 24 * 60 * 60);

/// Regenerate a cached self-signed certificate once it is older than 300 days (65 days before expiry).
const SELF_SIGNED_ROTATE_AGE: Duration = Duration::from_secs(300 * 24 * 60 * 60);

/// Builds a TLS [`ServerConfig`] from PEM-encoded certificate chain and private key files.
pub fn load_pem_files(cert_path: &Path, key_path: &Path) -> Result<Arc<ServerConfig>, String> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_path)
        .map_err(|error| {
            format!(
                "cannot read TLS certificate {}: {error}",
                cert_path.display()
            )
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| {
            format!(
                "invalid PEM certificate in {}: {error}",
                cert_path.display()
            )
        })?;
    if certs.is_empty() {
        return Err(format!("no certificates found in {}", cert_path.display()));
    }
    let key = PrivateKeyDer::from_pem_file(key_path).map_err(|error| {
        format!(
            "cannot read TLS private key {}: {error}",
            key_path.display()
        )
    })?;
    build_server_config(certs, key)
}

/// Loads a persisted self-signed certificate from `tls_dir` if it is fresh and covers `host_ip`, or generates and
/// persists a new one.
///
/// Persisting the certificate lets LAN teammates accept the self-signed browser warning once instead of on every
/// restart, while regenerating automatically whenever the host's LAN IP changes or the certificate nears expiry.
pub fn load_or_generate_self_signed(
    tls_dir: &Path,
    host_ip: Option<IpAddr>,
) -> Result<Arc<ServerConfig>, String> {
    let cert_path = tls_dir.join("cert.pem");
    let key_path = tls_dir.join("key.pem");
    let san_path = tls_dir.join("san.txt");
    let expected_sans = san_signature(host_ip);

    if is_cached_cert_usable(&cert_path, &key_path, &san_path, &expected_sans)
        && let Ok(config) = load_pem_files(&cert_path, &key_path)
    {
        return Ok(config);
    }

    let (cert_der, key_der) = generate_self_signed(host_ip)?;
    persist_self_signed(
        tls_dir,
        &cert_path,
        &key_path,
        &san_path,
        &expected_sans,
        &cert_der,
        &key_der,
    )?;
    build_server_config(vec![cert_der], key_der)
}

fn build_server_config(
    certs: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
) -> Result<Arc<ServerConfig>, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("TLS protocol configuration failed: {error}"))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|error| format!("TLS certificate/key mismatch or invalid key: {error}"))?;
    // Advertise HTTP/1.1 so WebSocket upgrades over TLS stay on standard RFC 6455 without HTTP/2 extended CONNECT.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

fn san_signature(host_ip: Option<IpAddr>) -> String {
    let mut entries = vec![
        "127.0.0.1".to_owned(),
        "::1".to_owned(),
        "localhost".to_owned(),
    ];
    if let Some(ip) = host_ip
        && !ip.is_loopback()
        && !ip.is_unspecified()
    {
        entries.push(ip.to_string());
    }
    entries.sort();
    entries.dedup();
    entries.join("\n")
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn is_cached_cert_usable(
    cert_path: &Path,
    key_path: &Path,
    san_path: &Path,
    expected_sans: &str,
) -> bool {
    if !cert_path.exists() || !key_path.exists() {
        return false;
    }
    let Ok(recorded) = fs::read_to_string(san_path) else {
        return false;
    };
    let Some((first_line, rest)) = recorded.split_once('\n') else {
        return false;
    };
    let Some(rotate_after) = first_line
        .strip_prefix("rotate_after=")
        .and_then(|value| value.trim().parse::<u64>().ok())
    else {
        return false;
    };
    if rest.trim() != expected_sans {
        return false;
    }
    now_unix_secs() < rotate_after
}

fn generate_self_signed(
    host_ip: Option<IpAddr>,
) -> Result<(CertificateDer<'static>, PrivateKeyDer<'static>), String> {
    let now = SystemTime::now();
    let mut params = CertificateParams::default();
    params.not_before = (now - Duration::from_secs(300)).into();
    params.not_after = (now + SELF_SIGNED_VALIDITY).into();
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params
        .distinguished_name
        .push(DnType::CommonName, "ax-devil LAN");
    params.subject_alt_names.push(SanType::DnsName(
        "localhost"
            .try_into()
            .map_err(|error| format!("invalid DNS SAN: {error}"))?,
    ));
    params.subject_alt_names.push(SanType::IpAddress(IpAddr::V4(
        std::net::Ipv4Addr::LOCALHOST,
    )));
    params.subject_alt_names.push(SanType::IpAddress(IpAddr::V6(
        std::net::Ipv6Addr::LOCALHOST,
    )));
    if let Some(ip) = host_ip
        && !ip.is_loopback()
        && !ip.is_unspecified()
    {
        params.subject_alt_names.push(SanType::IpAddress(ip));
    }

    let key_pair =
        KeyPair::generate().map_err(|error| format!("cannot generate TLS key pair: {error}"))?;
    let cert = params
        .self_signed(&key_pair)
        .map_err(|error| format!("cannot generate self-signed certificate: {error}"))?;
    let key_der = PrivateKeyDer::Pkcs8(key_pair.serialize_der().into());
    Ok((cert.der().clone(), key_der))
}

fn persist_self_signed(
    tls_dir: &Path,
    cert_path: &Path,
    key_path: &Path,
    san_path: &Path,
    expected_sans: &str,
    cert_der: &CertificateDer<'_>,
    key_der: &PrivateKeyDer<'_>,
) -> Result<(), String> {
    create_private_dir(tls_dir)?;
    let cert_pem = encode_pem("CERTIFICATE", cert_der.as_ref());
    let key_pem = encode_pem("PRIVATE KEY", key_der.secret_der());
    let rotate_after = now_unix_secs().saturating_add(SELF_SIGNED_ROTATE_AGE.as_secs());
    let san_record = format!("rotate_after={rotate_after}\n{expected_sans}\n");
    write_atomic(tls_dir, key_path, key_pem.as_bytes(), true)?;
    write_atomic(tls_dir, cert_path, cert_pem.as_bytes(), false)?;
    write_atomic(tls_dir, san_path, san_record.as_bytes(), false)?;
    Ok(())
}

fn create_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("cannot create TLS directory {}: {error}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("cannot secure TLS directory {}: {error}", dir.display()))?;
    }
    Ok(())
}

/// Writes `bytes` to a fresh temporary file in `dir` (tightening permissions on the file descriptor before writing
/// when `private` is true) and atomically renames it into `path`.
fn write_atomic(dir: &Path, path: &Path, bytes: &[u8], private: bool) -> Result<(), String> {
    let mut temp = tempfile::NamedTempFile::new_in(dir)
        .map_err(|error| format!("cannot create temp file for {}: {error}", path.display()))?;
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("cannot secure {}: {error}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = private;
    temp.write_all(bytes)
        .map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    temp.as_file()
        .sync_all()
        .map_err(|error| format!("cannot flush {}: {error}", path.display()))?;
    temp.persist(path)
        .map_err(|error| format!("cannot persist {}: {}", path.display(), error.error))?;
    Ok(())
}

fn encode_pem(label: &str, der: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut b64 = String::with_capacity(der.len().div_ceil(3) * 4);
    for chunk in der.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        b64.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        b64.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        b64.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        b64.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    let mut pem = format!("-----BEGIN {label}-----\n");
    for line in b64.as_bytes().chunks(64) {
        let text = std::str::from_utf8(line).unwrap_or("");
        pem.push_str(text);
        pem.push('\n');
    }
    pem.push_str(&format!("-----END {label}-----\n"));
    pem
}

/// Tracks active TLS handshakes per client IP so one peer cannot exhaust [`MAX_CONCURRENT_HANDSHAKES`].
struct PeerHandshakes {
    limit: Option<usize>,
    active: Mutex<HashMap<IpAddr, usize>>,
}

impl PeerHandshakes {
    fn new(limit: Option<usize>) -> Arc<Self> {
        Arc::new(Self {
            limit,
            active: Mutex::new(HashMap::new()),
        })
    }

    fn try_acquire(self: &Arc<Self>, ip: IpAddr) -> Option<PeerHandshakeGuard> {
        let limit = self.limit?;
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let count = active.entry(ip).or_insert(0);
        if *count >= limit {
            return None;
        }
        *count += 1;
        Some(PeerHandshakeGuard {
            ip,
            table: Arc::clone(self),
        })
    }
}

struct PeerHandshakeGuard {
    ip: IpAddr,
    table: Arc<PeerHandshakes>,
}

impl Drop for PeerHandshakeGuard {
    fn drop(&mut self) {
        let mut active = self.table.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = active.get_mut(&self.ip) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                active.remove(&self.ip);
            }
        }
    }
}

/// An [`axum::serve::Listener`] that terminates TLS on accepted TCP connections without blocking the accept loop on
/// individual handshakes. Owns the underlying [`TcpListener`] directly so dropping it closes the listening socket
/// immediately.
pub struct TlsListener {
    tcp: TcpListener,
    local_addr: SocketAddr,
    acceptor: TlsAcceptor,
    permits: Arc<Semaphore>,
    per_ip: Arc<PeerHandshakes>,
    tx: mpsc::Sender<(TlsStream<TcpStream>, SocketAddr)>,
    ready: mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
}

impl TlsListener {
    /// Wraps `tcp` with TLS termination using `config`.
    ///
    /// Pass `Some(limit)` for `per_ip_limit` when serving clients directly (preventing a single IP from starving the
    /// global handshake pool), or `None` when running behind a reverse proxy where every connection shares one IP.
    pub fn new(
        tcp: TcpListener,
        config: Arc<ServerConfig>,
        per_ip_limit: Option<usize>,
    ) -> io::Result<Self> {
        let local_addr = tcp.local_addr()?;
        let (tx, ready) = mpsc::channel(READY_QUEUE_CAPACITY);
        Ok(Self {
            tcp,
            local_addr,
            acceptor: TlsAcceptor::from(config),
            permits: Arc::new(Semaphore::new(MAX_CONCURRENT_HANDSHAKES)),
            per_ip: PeerHandshakes::new(per_ip_limit),
            tx,
            ready,
        })
    }

    fn spawn_handshake(&self, stream: TcpStream, peer: SocketAddr) {
        let _ = stream.set_nodelay(true);
        let peer_guard = if self.per_ip.limit.is_some() {
            match self.per_ip.try_acquire(peer.ip()) {
                Some(guard) => Some(guard),
                None => {
                    tracing::debug!(
                        "Dropping TLS connection from {peer}: per-IP handshake limit reached"
                    );
                    return;
                }
            }
        } else {
            None
        };
        let Ok(permit) = Arc::clone(&self.permits).try_acquire_owned() else {
            tracing::debug!("Dropping TLS connection from {peer}: global handshake limit reached");
            return;
        };
        let acceptor = self.acceptor.clone();
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let _peer_guard = peer_guard;
            let _permit = permit;
            match tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await {
                Ok(Ok(tls_stream)) => {
                    let _ = tx.send((tls_stream, peer)).await;
                }
                Ok(Err(error)) => {
                    tracing::debug!("TLS handshake failed from {peer}: {error}");
                }
                Err(_) => {
                    tracing::debug!("TLS handshake timed out from {peer}");
                }
            }
        });
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            tokio::select! {
                biased;
                ready = self.ready.recv() => {
                    if let Some(connection) = ready {
                        return connection;
                    }
                    std::future::pending::<()>().await;
                }
                accepted = self.tcp.accept() => {
                    match accepted {
                        Ok((stream, peer)) => self.spawn_handshake(stream, peer),
                        Err(error) => {
                            tracing::debug!("TLS TCP accept error: {error}");
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                    }
                }
            }
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(self.local_addr)
    }
}

/// Adapts an [`axum::Router`] for [`axum::serve`] with [`TlsListener`], injecting [`axum::extract::ConnectInfo<SocketAddr>`]
/// for every accepted TLS peer.
#[derive(Clone)]
pub struct TlsMakeService(axum::Router);

/// Wraps `router` so handlers can extract `ConnectInfo<SocketAddr>` over [`TlsListener`].
pub fn make_service(router: axum::Router) -> TlsMakeService {
    TlsMakeService(router)
}

impl<'a> tower_service::Service<axum::serve::IncomingStream<'a, TlsListener>> for TlsMakeService {
    type Response = axum::Router;
    type Error = std::convert::Infallible;
    type Future = std::future::Ready<Result<Self::Response, Self::Error>>;

    fn poll_ready(
        &mut self,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn call(&mut self, incoming: axum::serve::IncomingStream<'a, TlsListener>) -> Self::Future {
        let peer = *incoming.remote_addr();
        let router = self
            .0
            .clone()
            .layer(axum::Extension(axum::extract::ConnectInfo(peer)));
        std::future::ready(Ok(router))
    }
}

#[cfg(test)]
#[path = "tls_tests.rs"]
mod tests;
