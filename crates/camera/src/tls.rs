//! Shared camera TLS policy, with an explicit ring provider rather than a process-wide default provider.

use std::ffi::OsStr;
use std::sync::{Arc, OnceLock};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, ring, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme};
use rustls_platform_verifier::BuilderVerifierExt;

use crate::error::{CameraError, ErrorKind};

/// Accepts any certificate chain.
#[derive(Debug)]
struct AcceptAnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// The client configuration every device request uses.
pub(crate) fn client_config() -> Result<ClientConfig, CameraError> {
    static CONFIG: OnceLock<Result<ClientConfig, CameraError>> = OnceLock::new();
    CONFIG
        .get_or_init(|| configure(std::env::var_os("AX_DEVIL_CAMERA_TLS").as_deref()))
        .clone()
}

fn configure(setting: Option<&OsStr>) -> Result<ClientConfig, CameraError> {
    let provider = Arc::new(ring::default_provider());
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|_| {
            CameraError::new(
                ErrorKind::Unsupported,
                "TLS cannot be set up on this machine",
            )
        })?;
    let builder = match setting {
        None => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAnyCertificate(provider))),
        Some(value) if value == "system" => builder.with_platform_verifier().map_err(|_| {
            CameraError::new(ErrorKind::Unsupported, "cannot load system TLS trust")
        })?,
        Some(path) => {
            let bundle = std::fs::read_to_string(path).map_err(|_| {
                CameraError::new(
                    ErrorKind::InvalidTarget,
                    "cannot read AX_DEVIL_CAMERA_TLS PEM bundle",
                )
            })?;
            builder.with_root_certificates(custom_roots(&bundle)?)
        }
    };
    Ok(builder.with_no_client_auth())
}

// Certificate-only PEM iterators skip other blocks, including accidentally supplied private keys.
fn custom_roots(bundle: &str) -> Result<RootCertStore, CameraError> {
    let invalid = || {
        CameraError::new(
            ErrorKind::InvalidTarget,
            "AX_DEVIL_CAMERA_TLS requires one or more PEM certificates and no other content or private keys",
        )
    };
    let mut roots = RootCertStore::empty();
    let mut lines = bundle.lines().filter(|line| !line.trim().is_empty());
    while let Some(header) = lines.next() {
        if header != "-----BEGIN CERTIFICATE-----" {
            return Err(invalid());
        }
        let mut encoded = String::new();
        loop {
            match lines.next().ok_or_else(invalid)? {
                "-----END CERTIFICATE-----" => break,
                line => encoded.push_str(line),
            }
        }
        let der = STANDARD.decode(encoded).map_err(|_| invalid())?;
        roots
            .add(CertificateDer::from(der))
            .map_err(|_| invalid())?;
    }
    if roots.is_empty() {
        return Err(invalid());
    }
    Ok(roots)
}

#[cfg(test)]
mod tests;
