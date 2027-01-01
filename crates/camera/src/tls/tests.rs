use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair};
use rustls::ServerConfig;
use rustls::pki_types::PrivatePkcs8KeyDer;
use tokio_rustls::{TlsAcceptor, TlsConnector};

use super::*;

fn authority() -> CertifiedIssuer<'static, KeyPair> {
    let mut params = CertificateParams::default();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap()
}

fn pem(ca: &CertifiedIssuer<'_, KeyPair>) -> String {
    let body = STANDARD.encode(ca.der());
    format!("-----BEGIN CERTIFICATE-----\n{body}\n-----END CERTIFICATE-----\n")
}

#[tokio::test]
async fn verified_connections_require_both_a_trusted_issuer_and_matching_san() {
    let ca = authority();
    let key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec!["camera.test".into(), "192.0.2.1".into()])
        .unwrap()
        .signed_by(&key, &ca)
        .unwrap();
    let server = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf.der().clone()],
            PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
        )
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(server));
    let accepts = async |setting, name: &'static str| {
        let connector = TlsConnector::from(Arc::new(configure(setting).unwrap()));
        let (client, server) = tokio::io::duplex(16_384);
        let (result, _) = tokio::join!(
            connector.connect(ServerName::try_from(name).unwrap(), client),
            acceptor.accept(server),
        );
        result.is_ok()
    };

    let file = tempfile::NamedTempFile::new().unwrap();
    let setting = Some(file.path().as_os_str());
    let unrelated = pem(&authority());
    std::fs::write(file.path(), &unrelated).unwrap();
    assert!(!accepts(setting, "camera.test").await);
    assert!(!accepts(Some(OsStr::new("system")), "camera.test").await);
    std::fs::write(file.path(), format!("{unrelated}{}", pem(&ca))).unwrap();
    assert!(accepts(setting, "camera.test").await);
    assert!(accepts(setting, "192.0.2.1").await);
    assert!(!accepts(setting, "other.test").await);
    assert!(!accepts(setting, "192.0.2.2").await);
}

#[test]
fn rejects_empty_or_partial_bundles_instead_of_silently_skipping_bad_blocks() {
    let cert = pem(&authority());
    assert!(custom_roots("").is_err());
    for extra in [
        "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----",
        "-----BEGIN ENCRYPTED PRIVATE KEY-----",
        "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----",
        "-----BEGIN CERTIFICATE-----\nAA==",
        "trailing junk",
    ] {
        assert!(custom_roots(&format!("{cert}{extra}")).is_err());
    }
}
