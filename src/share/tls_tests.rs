use super::*;
use axum::Router;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn self_signed_certificate_persists_and_regenerates_when_lan_ip_changes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ip_a: IpAddr = "192.168.1.42".parse().unwrap();
    let ip_b: IpAddr = "10.0.0.9".parse().unwrap();

    load_or_generate_self_signed(dir.path(), Some(ip_a)).expect("generate initial cert");
    let cert_first = fs::read_to_string(dir.path().join("cert.pem")).expect("cert.pem");

    load_or_generate_self_signed(dir.path(), Some(ip_a)).expect("reuse cached cert");
    let cert_second = fs::read_to_string(dir.path().join("cert.pem")).expect("cert.pem");
    assert_eq!(
        cert_first, cert_second,
        "same host IP must reuse persisted certificate"
    );

    load_or_generate_self_signed(dir.path(), Some(ip_b)).expect("regenerate for new IP");
    let cert_third = fs::read_to_string(dir.path().join("cert.pem")).expect("cert.pem");
    assert_ne!(
        cert_first, cert_third,
        "new host IP must regenerate certificate with updated SAN"
    );
}

#[test]
fn pem_loader_rejects_missing_or_empty_files() {
    let dir = tempfile::tempdir().expect("tempdir");
    let missing = dir.path().join("missing.pem");
    let err = load_pem_files(&missing, &missing).unwrap_err();
    assert!(err.contains("cannot read TLS certificate"), "{err}");

    let empty = dir.path().join("empty.pem");
    fs::write(&empty, b"").unwrap();
    let err = load_pem_files(&empty, &empty).unwrap_err();
    assert!(err.contains("no certificates found"), "{err}");
}

#[tokio::test]
async fn slow_tls_handshake_does_not_block_other_clients() {
    let dir = tempfile::tempdir().expect("tempdir");
    let server_config = load_or_generate_self_signed(dir.path(), None).expect("tls config");
    let cert_der = CertificateDer::from_pem_file(dir.path().join("cert.pem")).expect("cert");

    let tcp = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = tcp.local_addr().unwrap();
    let tls_listener = TlsListener::new(tcp, server_config, Some(DEFAULT_MAX_PER_IP_HANDSHAKES))
        .expect("tls listener");

    let router = Router::new().fallback(|| async { "pong" });
    let server = tokio::spawn(async move {
        let _ = axum::serve(tls_listener, router).await;
    });

    // Client 1 opens a TCP socket and stalls (never sends ClientHello).
    let _stalled = TcpStream::connect(addr).await.expect("connect stalled");

    // Client 2 completes a real TLS handshake and HTTP GET immediately while Client 1 is still stalled.
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert_der).expect("add root");
    let client_config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    let connector = tokio_rustls::TlsConnector::from(Arc::new(client_config));
    let stream = TcpStream::connect(addr).await.expect("connect fast");
    let mut tls = tokio::time::timeout(
        Duration::from_secs(2),
        connector.connect("localhost".try_into().unwrap(), stream),
    )
    .await
    .expect("fast client must not be blocked by stalled client")
    .expect("tls handshake");

    tls.write_all(b"GET /ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut response = String::new();
    tls.read_to_string(&mut response).await.unwrap();
    assert!(response.contains("200 OK"), "{response}");
    assert!(response.ends_with("pong"), "{response}");

    server.abort();
}
