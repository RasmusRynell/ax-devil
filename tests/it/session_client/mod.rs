//! What the tests that start the real backend share: a bare Session socket client (JSON in, JSON out) and a settings
//! file that keeps the backend off the network.

// Each test crate that includes this module uses a different part of it.
#![allow(dead_code)]

use futures_util::{SinkExt, Stream, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::{error::Elapsed, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

/// Writes `path` as a settings file with the scan at launch off, so a backend started on it never probes the network
/// the test runs on.
pub fn quiet_config(path: &std::path::Path) {
    let file = json!({"version": settings::VERSION, "settings": {"scan.on_startup": false}});
    std::fs::write(path, file.to_string()).unwrap();
}

/// Credential published by a test backend under its temporary state home.
pub fn local_password(folder: &std::path::Path, address: &str) -> String {
    let port = address.parse::<std::net::SocketAddr>().unwrap().port();
    std::fs::read_to_string(folder.join(format!("state/ax-devil/local/{port}.key"))).unwrap()
}

/// Bounds every wait, so a broken backend fails the test instead of hanging it.
const WAIT: Duration = Duration::from_secs(20);

/// A WebSocket to the backend.
pub struct Socket(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Socket {
    /// Connects to `path` of the backend at `address`.
    pub async fn connect(address: &str, path: &str) -> Self {
        let (socket, _) = timeout(WAIT, connect_async(format!("ws://{address}{path}")))
            .await
            .expect("socket handshake timed out")
            .unwrap();
        Self(socket)
    }

    /// Opens the Session socket and says hello as the owner of a session of its own, with the server password if
    /// there is one.
    pub async fn own(address: &str, password: Option<&str>) -> Self {
        let mut socket = Self::connect(address, "/api/session").await;
        let hello = json!({
            "type": "hello",
            "auth": {"type": "own", "serverPassword": password.unwrap_or(crate::common::LOCAL_KEY)},
            "cursors": {"show": true, "share": true},
        });
        socket.say(hello).await;
        socket
    }

    /// Opens a Session socket as a Guest using the link from the Owner.
    pub async fn join(address: &str, link: &str) -> Self {
        let mut socket = Self::connect(address, "/api/session").await;
        socket
            .say(json!({
                "type": "hello", "auth": {"type": "join", "link": link},
                "cursors": {"show": true, "share": true},
            }))
            .await;
        socket
    }

    /// Sends one message.
    pub async fn say(&mut self, message: Value) {
        timeout(WAIT, self.0.send(Message::text(message.to_string())))
            .await
            .expect("socket send timed out")
            .unwrap();
    }

    /// The next message that satisfies `wanted`, within one deadline for the entire search.
    pub async fn until(&mut self, expected: &str, mut wanted: impl FnMut(&Value) -> bool) -> Value {
        search(&mut self.0, |message| {
            let Message::Text(text) = message else {
                return None;
            };
            let value = serde_json::from_str(&text).unwrap();
            wanted(&value).then_some(value)
        })
        .await
        .unwrap_or_else(|_| panic!("Timed out waiting for {expected}"))
        .unwrap_or_else(|| panic!("The socket closed before {expected}"))
    }

    /// The first binary message that satisfies `wanted`, skipping the rest.
    pub async fn until_binary(&mut self, mut wanted: impl FnMut(&[u8]) -> bool) -> Vec<u8> {
        search(&mut self.0, |message| match message {
            Message::Binary(bytes) if wanted(&bytes) => Some(bytes.to_vec()),
            _ => None,
        })
        .await
        .expect("no matching binary message in time")
        .expect("the socket closed")
    }

    /// The Doc once none of its items is pending.
    pub async fn settled_doc(&mut self) -> Value {
        self.until("document with all items resolved", |message| {
            let items = &message["doc"]["workspace"]["items"];
            message["type"] == "doc"
                && items.as_array().is_some_and(|items| {
                    !items.is_empty()
                        && items
                            .iter()
                            .all(|item| item["resolution"]["status"] != "Pending")
                })
        })
        .await
    }

    /// Reads until the socket closes; the code of the close frame, 0 when the connection just dropped.
    pub async fn closed(&mut self) -> u16 {
        search(&mut self.0, |message| match message {
            Message::Close(frame) => Some(frame.map_or(1005, |frame| frame.code.into())),
            _ => None,
        })
        .await
        .expect("the socket stayed open")
        .unwrap_or(0)
    }
}

/// A single deadline covers the entire search, including any unrelated heartbeats and data.
async fn search<T>(
    stream: &mut (impl Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin),
    mut wanted: impl FnMut(Message) -> Option<T>,
) -> Result<Option<T>, Elapsed> {
    timeout(WAIT, async {
        while let Some(Ok(message)) = stream.next().await {
            if let Some(found) = wanted(message) {
                return Some(found);
            }
        }
        None
    })
    .await
}

#[cfg(test)]
mod tests;

async fn response(address: &str, request: String) -> String {
    timeout(WAIT, async {
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    })
    .await
    .expect("HTTP request timed out")
}

/// `GET path` on the backend at `address` with the server `password`, and the JSON body of the answer.
pub async fn get(address: &str, path: &str, password: &str) -> Value {
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {password}\r\nConnection: close\r\n\r\n"
    );
    let response = response(address, request).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
}

/// `POST path` with the JSON `body` to the backend at `address`, and the JSON body of the answer.
pub async fn post(address: &str, path: &str, body: &Value) -> Value {
    let body = body.to_string();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        crate::common::LOCAL_KEY,
        body.len()
    );
    let response = response(address, request).await;
    assert!(response.starts_with("HTTP/1.1 2"), "{response}");
    let body = response.split_once("\r\n\r\n").unwrap().1;
    // An answer with no content (204) has no body.
    if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(body).unwrap()
    }
}

/// `PATCH /api/settings` with the JSON `body` and the server `password`, and the JSON body of the answer.
pub async fn patch_settings(address: &str, password: &str, body: &Value) -> Value {
    let body = body.to_string();
    let request = format!(
        "PATCH /api/settings HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {password}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let response = response(address, request).await;
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap()
}

/// A loopback TCP proxy to a backend whose connections the test can cut, as a dropped network does: the peers just
/// see their connection end, with no WebSocket close frame.
pub struct Proxy {
    address: String,
    connections: std::sync::Arc<std::sync::Mutex<Vec<JoinHandle<()>>>>,
    accepting: JoinHandle<()>,
}

impl Proxy {
    /// A proxy to `target`, listening on a free loopback port.
    pub async fn to(target: &str) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let connections = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let target = target.to_owned();
        let accepting = tokio::spawn({
            let connections = connections.clone();
            async move {
                while let Ok((mut client, _)) = listener.accept().await {
                    let target = target.clone();
                    let relay = tokio::spawn(async move {
                        if let Ok(mut server) = TcpStream::connect(&target).await {
                            let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
                        }
                    });
                    connections.lock().unwrap().push(relay);
                }
            }
        });
        Self {
            address,
            connections,
            accepting,
        }
    }

    /// Where to connect instead of the backend.
    pub fn address(&self) -> &str {
        &self.address
    }

    /// Ends every connection through the proxy at once; new ones are relayed again.
    pub fn cut(&self) {
        for relay in self.connections.lock().unwrap().drain(..) {
            relay.abort();
        }
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.cut();
        self.accepting.abort();
    }
}
