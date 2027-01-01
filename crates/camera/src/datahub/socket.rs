//! DataHub JSON-RPC over the camera WebSocket.

use std::collections::VecDeque;
use std::time::Duration;

use tokio::time::timeout;
use tracing::warn;

use super::protocol::{self, Incoming, Sample};
use crate::device::Device;
use crate::error::{CameraError, ErrorKind};
use crate::websocket::{self, protocol};

/// How many samples that arrive before the subscription is confirmed are kept; the oldest are dropped first.
const EARLY: usize = 64;

/// Samples that arrived before a request was answered: at most [`EARLY`], and how many older ones were dropped.
#[derive(Default)]
pub(super) struct Early {
    pub(super) samples: VecDeque<Sample>,
    pub(super) dropped: u64,
}

pub(super) struct Socket {
    socket: websocket::Socket,
    timeout: Duration,
    requests: u32,
}

impl Socket {
    pub(super) async fn open(device: &Device) -> Result<Self, CameraError> {
        Ok(Self {
            socket: websocket::Socket::datahub(device).await?,
            timeout: device.camera.timeout,
            requests: 0,
        })
    }

    /// Sends a request and returns its result. Samples that arrive meanwhile go to `early`. The camera's timeout
    /// covers the whole exchange, whatever else arrives meanwhile.
    pub(super) async fn call(
        &mut self,
        method: &str,
        params: &serde_json::Value,
        early: &mut Early,
    ) -> Result<serde_json::Value, CameraError> {
        self.requests += 1;
        let id = format!("ax-devil-{}", self.requests);
        let wait = self.timeout;
        let exchange = async {
            self.socket
                .send_text(protocol::request(&id, method, params))
                .await?;
            loop {
                match self.receive().await? {
                    Incoming::Sample(sample) => {
                        if early.samples.len() == EARLY {
                            early.samples.pop_front();
                            early.dropped += 1;
                            warn!(
                                "DataHub samples arrived faster than the subscription was confirmed; the oldest was dropped"
                            );
                        }
                        early.samples.push_back(sample);
                    }
                    Incoming::Response(response) => {
                        return protocol::result(&response, &id, method);
                    }
                    Incoming::Ignored => {}
                }
            }
        };
        timeout(wait, exchange).await.unwrap_or_else(|_| {
            Err(CameraError::new(
                ErrorKind::TimedOut,
                format!("no answer to DataHub {method} in time"),
            ))
        })
    }

    async fn receive(&mut self) -> Result<Incoming, CameraError> {
        protocol::parse(self.socket.receive().await?.as_str())
    }

    /// Waits for the next sample, however long that takes.
    pub(super) async fn next_sample(&mut self) -> Result<Sample, CameraError> {
        loop {
            match self.receive().await? {
                Incoming::Sample(sample) => return Ok(sample),
                Incoming::Response(_) => {
                    return Err(protocol(
                        "the camera sent an answer to a request never made",
                    ));
                }
                Incoming::Ignored => {}
            }
        }
    }

    pub(super) async fn close(self) {
        self.socket.close().await;
    }
}
