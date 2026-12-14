//! VAPIX Event Data Stream: one subscription for all requested filters.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};

use crate::live::{Counters, FeedOut};
use crate::websocket::{Socket, protocol};
use crate::{Camera, CameraError, Device, ErrorKind, Feed, Reconnect, Stats, Status};

const CONTEXT: &str = "ax-devil-events";
const CONFIGURE: &str = "events:configure";
const EARLY: usize = 64;

/// A property value or event from the camera, with the original VAPIX message fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notification {
    /// The connection that supplied this value (see [`Status::Live`]).
    pub epoch: u32,
    /// Full topic, not the filter it matched.
    pub topic: String,
    /// Camera time, milliseconds since the Unix epoch.
    pub timestamp_ms: i64,
    /// Origin of the event, such as the audio input.
    pub source: Map<String, Value>,
    /// Which property of that source.
    pub key: Map<String, Value>,
    /// The event's fields as sent, including non-boolean values.
    pub data: Map<String, Value>,
}

impl Notification {
    /// Reads a boolean data field without treating a missing or unknown value as false.
    pub fn flag(&self, name: &str) -> Option<bool> {
        match self.data.get(name)? {
            Value::Bool(value) => Some(*value),
            Value::String(value) if value == "1" || value.eq_ignore_ascii_case("true") => {
                Some(true)
            }
            Value::String(value) if value == "0" || value.eq_ignore_ascii_case("false") => {
                Some(false)
            }
            _ => None,
        }
    }
}

/// A subscription. Dropping it aborts the worker; [`Self::close`] waits for it.
#[derive(Debug)]
pub struct LiveEvents {
    /// Current values followed by changes, in wire order. Invalidate cached values on a gap.
    pub events: mpsc::Receiver<Feed<Notification>>,
    /// Property values are valid only while live and only for the matching epoch. Discard
    /// cached values on disconnect, even if the camera has not sent a new value yet.
    pub status: watch::Receiver<Status>,
    counters: Arc<Counters>,
    worker: JoinSet<()>,
}

impl LiveEvents {
    /// Stops the subscription and waits for the connection to close.
    pub async fn close(mut self) {
        self.events.close();
        self.worker.join_next().await;
    }

    /// Reconnects and lost notifications since opening.
    pub fn stats(&self) -> Stats {
        Stats {
            reconnects: self.counters.reconnects.load(Ordering::Relaxed),
            feed_lost: self.counters.feed_lost.load(Ordering::Relaxed),
            ..Stats::default()
        }
    }
}

/// Subscribes to one or more VAPIX topic filters on a single WebSocket in the current Tokio runtime.
/// An empty filter or a rejected subscription ends in [`Status::Failed`]. A lost connection is
/// retried with backoff and a fresh set of initial properties, never replaying cached values.
pub fn open_events(camera: &Camera, topic_filters: &[&str]) -> LiveEvents {
    let (tx, events) = mpsc::channel(256);
    let (status_tx, status) = watch::channel(Status::Connecting);
    let counters = Arc::new(Counters::default());
    let mut worker = JoinSet::new();
    let ready = configure(topic_filters)
        .and_then(|request| Device::new(camera).map(|device| (device, request)));
    let mut link = Link {
        out: FeedOut::new(tx.clone()),
        status: status_tx,
        counters: Arc::clone(&counters),
        epoch: 0,
        attempt: 0,
    };
    worker.spawn(async move {
        let end = match ready {
            Ok((device, request)) => link.run(&device, &request, tx).await,
            Err(error) => Status::Failed(error),
        };
        link.status.send_replace(end);
    });
    LiveEvents {
        events,
        status,
        counters,
        worker,
    }
}

fn configure(filters: &[&str]) -> Result<String, CameraError> {
    if filters.is_empty() || filters.iter().any(|filter| filter.trim().is_empty()) {
        return Err(protocol("supply at least one non-empty event topic filter"));
    }
    let list: Vec<_> = filters
        .iter()
        .map(|filter| json!({ "topicFilter": filter }))
        .collect();
    Ok(json!({
        "apiVersion": "1.0", "method": CONFIGURE, "context": CONTEXT,
        "params": { "eventFilterList": list }
    })
    .to_string())
}

struct Link {
    out: FeedOut<Notification>,
    status: watch::Sender<Status>,
    counters: Arc<Counters>,
    epoch: u32,
    attempt: u32,
}

impl Link {
    async fn run(
        &mut self,
        device: &Device,
        request: &str,
        tx: mpsc::Sender<Feed<Notification>>,
    ) -> Status {
        loop {
            let error = match self.connection(device, request, &tx).await {
                Ok(()) => return Status::Closed,
                Err(error) if !error.kind.retryable() => return Status::Failed(error),
                Err(error) => error,
            };
            let next_in = Reconnect::MQTT.delay(self.attempt);
            self.attempt += 1;
            self.status
                .send_replace(Status::Reconnecting { error, next_in });
            tokio::select! {
                _ = tx.closed() => return Status::Closed,
                () = sleep(next_in) => {}
            }
        }
    }

    async fn connection(
        &mut self,
        device: &Device,
        request: &str,
        tx: &mpsc::Sender<Feed<Notification>>,
    ) -> Result<(), CameraError> {
        let mut socket = tokio::select! {
            _ = tx.closed() => return Ok(()),
            opened = Socket::events(device) => opened?,
        };
        let epoch = self.epoch;
        let mut early = VecDeque::new();
        let mut dropped = 0;
        let subscribe = async {
            socket.send_text(request.to_owned()).await?;
            while let Some(event) = receive(&mut socket, epoch).await? {
                if early.len() == EARLY {
                    early.pop_front();
                    dropped += 1;
                }
                early.push_back(event);
            }
            Ok::<_, CameraError>(())
        };
        tokio::select! {
            _ = tx.closed() => return Ok(()),
            result = timeout(device.camera.timeout, subscribe) => {
                result.map_err(|_| CameraError::new(
                    ErrorKind::TimedOut, "no answer to events:configure in time",
                ))??;
            }
        }
        if epoch > 0 {
            Counters::add(&self.counters.reconnects, 1);
        }
        self.epoch += 1;
        self.attempt = 0;
        self.status.send_replace(Status::Live { epoch });
        self.out.lose(dropped, &self.counters);
        loop {
            let event = match early.pop_front() {
                Some(event) => event,
                None => tokio::select! {
                    _ = tx.closed() => break,
                    result = receive(&mut socket, epoch) => {
                        result?.ok_or_else(|| protocol("unexpected events:configure response"))?
                    }
                },
            };
            if self.out.send(event, &self.counters).is_err() {
                break;
            }
        }
        socket.close().await;
        Ok(())
    }
}

/// `None` is the matching configure acknowledgement. No notification is published before it.
async fn receive(socket: &mut Socket, epoch: u32) -> Result<Option<Notification>, CameraError> {
    let mut frame: Value = serde_json::from_str(&socket.receive().await?)
        .map_err(|_| protocol("the camera sent invalid event JSON"))?;
    if frame.get("error").is_some() {
        return Err(protocol(
            "the camera rejected the event subscription; check the topic filters",
        ));
    }
    match frame["method"].as_str() {
        Some(CONFIGURE) if frame["context"] == CONTEXT && frame["data"].is_object() => {
            return Ok(None);
        }
        Some("events:notify") => {}
        _ => return Err(protocol("unexpected event stream response")),
    }
    let invalid = || protocol("the camera sent a damaged event notification");
    let event = frame
        .pointer_mut("/params/notification")
        .ok_or_else(invalid)?;
    let topic = event["topic"]
        .as_str()
        .filter(|topic| !topic.is_empty())
        .ok_or_else(invalid)?
        .to_owned();
    let timestamp_ms = event["timestamp"].as_i64().ok_or_else(invalid)?;
    let message = event
        .get_mut("message")
        .and_then(Value::as_object_mut)
        .ok_or_else(invalid)?;
    let mut fields = |name: &str| match message.remove(name) {
        Some(Value::Object(values)) => Ok(values),
        _ => Err(invalid()),
    };
    Ok(Some(Notification {
        epoch,
        topic,
        timestamp_ms,
        source: fields("source")?,
        key: fields("key")?,
        data: fields("data")?,
    }))
}
