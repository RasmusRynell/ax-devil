//! Fakes of a camera for the integration tests. Each test file uses part of them, hence the allow.
#![allow(dead_code)] // Shared by several test files; none of them uses everything.

pub mod digest;
pub mod fake_analytics;
pub mod fake_broker;
pub mod fake_datahub;
pub mod fake_rtsp;
pub mod fake_tunnel;
pub mod fake_vapix;
pub mod log;
pub mod tls_server;

pub mod pictures;
mod rtp_packets;

/// Check that a terminal status was the worker's last update.
pub async fn ended(status: &mut tokio::sync::watch::Receiver<camera::Status>) {
    let changed = tokio::time::timeout(std::time::Duration::from_secs(5), status.changed())
        .await
        .expect("the connection task did not finish");
    assert!(
        changed.is_err(),
        "unexpected further status: {:?}",
        status.borrow()
    );
}
