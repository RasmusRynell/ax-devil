//! A VAPIX WebSocket: token, upgrade, bounded text frames and a heartbeat.

use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::Method;
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error, Message, Utf8Bytes};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, connect_async_tls_with_config,
};
use url::Url;

use crate::device::{Call, Device};
use crate::error::{CameraError, ErrorKind};
use crate::target::Scheme;
use crate::tls;

/// How often an idle connection is pinged. Anything received counts as a sign of life; a ping unanswered for half
/// this long ends the connection. A quiet topic is not an error, a dead connection is.
const HEARTBEAT: Duration = Duration::from_secs(30);
/// How long a polite close may take.
const CLOSE: Duration = Duration::from_secs(1);
/// The largest frame and the largest assembled message accepted. A sample is a scene frame of a few kilobytes, so this
/// is generous; it bounds what a connected endpoint can make this process hold.
const LARGEST_MESSAGE: usize = 4 << 20;

/// An open camera connection.
pub(super) struct Socket {
    stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_ping: Instant,
    pong_due: Option<Instant>,
}

impl Socket {
    pub(super) async fn datahub(device: &Device) -> Result<Self, CameraError> {
        let token = device.call_basic_anywhere(&SESSION).await?;
        Self::open(device, &token, "/vapix/ws/v1", ("apis", "data-hub")).await
    }

    pub(super) async fn events(device: &Device) -> Result<Self, CameraError> {
        let token = device.call(&SESSION).await?;
        Self::open(
            device,
            &token,
            "/vapix/ws-data-stream",
            ("sources", "events"),
        )
        .await
    }

    /// Upgrades on the same host and port as the token request. Neither step follows a redirect.
    async fn open(
        device: &Device,
        token: &[u8],
        path: &str,
        api: (&str, &str),
    ) -> Result<Self, CameraError> {
        let camera = &device.camera;
        let token = String::from_utf8_lossy(token);
        let token = token.trim();
        if token.is_empty() {
            return Err(protocol("the camera gave an empty session token"));
        }
        let (scheme, connector) = match camera.web.scheme {
            Scheme::Http => ("ws", Connector::Plain),
            Scheme::Https => ("wss", Connector::Rustls(Arc::new(tls::client_config()?))),
        };
        let mut url = Url::parse(&format!(
            "{scheme}://{}:{}{path}",
            camera.host, camera.web.port
        ))
        .map_err(|_| {
            CameraError::new(
                ErrorKind::InvalidTarget,
                "the camera address is not a valid URL",
            )
        })?;
        url.query_pairs_mut()
            .append_pair("wssession", token)
            .append_pair(api.0, api.1);
        // The token is in this URL and nowhere else: no error below is built from the URL.
        let config = WebSocketConfig::default()
            .max_message_size(Some(LARGEST_MESSAGE))
            .max_frame_size(Some(LARGEST_MESSAGE));
        let handshake =
            connect_async_tls_with_config(url.as_str(), Some(config), false, Some(connector));
        let (stream, _) = match timeout(camera.timeout, handshake).await {
            Ok(result) => result.map_err(|error| transport(&error, false))?,
            Err(_) => {
                return Err(CameraError::new(
                    ErrorKind::TimedOut,
                    "no answer to the WebSocket upgrade in time",
                ));
            }
        };
        Ok(Self {
            stream,
            next_ping: Instant::now() + HEARTBEAT,
            pong_due: None,
        })
    }

    pub(super) async fn send_text(&mut self, text: String) -> Result<(), CameraError> {
        self.send(Message::text(text)).await
    }

    /// Closes politely, within a second; whether the camera answers does not matter.
    pub(super) async fn close(mut self) {
        let _ = timeout(CLOSE, self.stream.close(None)).await;
    }

    async fn send(&mut self, message: Message) -> Result<(), CameraError> {
        self.stream
            .send(message)
            .await
            .map_err(|error| transport(&error, true))
    }

    /// The next text message, keeping the connection alive meanwhile.
    pub(super) async fn receive(&mut self) -> Result<Utf8Bytes, CameraError> {
        loop {
            enum Wake {
                Frame(Option<Result<Message, Error>>),
                Ping,
                Dead,
            }
            let wake = tokio::select! {
                frame = self.stream.next() => Wake::Frame(frame),
                () = sleep_until(self.next_ping) => Wake::Ping,
                () = due(self.pong_due) => Wake::Dead,
            };
            match wake {
                Wake::Frame(None) => return Err(lost("the camera closed the connection")),
                Wake::Frame(Some(Err(error))) => return Err(transport(&error, true)),
                Wake::Frame(Some(Ok(message))) => {
                    self.next_ping = Instant::now() + HEARTBEAT;
                    self.pong_due = None;
                    match message {
                        Message::Text(text) => return Ok(text),
                        Message::Ping(_) | Message::Pong(_) => {}
                        Message::Close(_) => return Err(lost("the camera closed the connection")),
                        Message::Binary(_) | Message::Frame(_) => {
                            return Err(protocol("the camera sent a frame that is not text"));
                        }
                    }
                }
                Wake::Ping => {
                    self.send(Message::Ping(Vec::new().into())).await?;
                    self.next_ping = Instant::now() + HEARTBEAT;
                    self.pong_due = Some(Instant::now() + HEARTBEAT / 2);
                }
                Wake::Dead => return Err(lost("the camera stopped answering pings")),
            }
        }
    }
}

const SESSION: Call<'static> = Call {
    method: Method::GET,
    path: "/axis-cgi/wssession.cgi",
    query: &[],
    json: None,
    signed: true,
};

pub(super) fn protocol(detail: &str) -> CameraError {
    CameraError::new(ErrorKind::Unsupported, detail)
}

/// Completes when `at` has passed; never when there is none.
async fn due(at: Option<Instant>) {
    match at {
        Some(at) => sleep_until(at).await,
        None => std::future::pending().await,
    }
}

fn lost(detail: &str) -> CameraError {
    CameraError::new(ErrorKind::Lost, detail)
}

/// The error for a failure of the connection, from the library's typed values, never from their text. `up` is whether
/// the upgrade had succeeded; before it, a transport failure means the camera could not be reached.
fn transport(error: &Error, up: bool) -> CameraError {
    let ended = if up {
        ErrorKind::Lost
    } else {
        ErrorKind::Unreachable
    };
    match error {
        // The answer to the upgrade was not 101: a redirect is an answer from elsewhere, a 401 a token not accepted.
        Error::Http(response) => {
            let status = response.status().as_u16();
            let kind = if status == 401 {
                ErrorKind::LoginRejected
            } else {
                ErrorKind::of_status(status)
            };
            CameraError::new(
                kind,
                format!("the WebSocket upgrade was answered with HTTP {status}"),
            )
        }
        Error::Io(io) => CameraError::new(ended, io.kind().to_string()),
        Error::Tls(_) => CameraError::new(ended, "the TLS connection failed"),
        // A camera that sends more than any sample is not speaking the protocol; another try would meet the same.
        Error::Capacity(_) => protocol("the camera sent an oversized WebSocket message"),
        Error::ConnectionClosed | Error::AlreadyClosed => lost("the camera closed the connection"),
        Error::Url(_) => CameraError::new(
            ErrorKind::InvalidTarget,
            "the camera address cannot be used",
        ),
        _ => CameraError::new(
            ErrorKind::Malformed,
            "the WebSocket connection broke its protocol",
        ),
    }
}
