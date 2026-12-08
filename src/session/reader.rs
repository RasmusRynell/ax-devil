//! The reader half of a Session socket: what the client sends, on three lanes with their own budgets.
//!
//! - Cursor (and time sync): 60 a second, over budget dropped.
//! - View: only the latest one waits and at most 60 a second are applied; an overwritten one counts as done. Never
//!   closes the socket. A command sent after a waiting view applies that view first, so order is kept.
//! - Command: 30 a second with a burst of 60 (and 30 a second / burst 30 for viewports). Over budget is paced (the
//!   reader waits for the next token and logs a warning with the recent command kinds), never closing the socket.
//!
//! Anything a seat's standing does not allow is answered with a refused `Ack` or settled without effect; only a
//! malformed or oversized message ends the connection.

use super::{
    exit::{Exit, INVALID_DATA, NOT_ALLOWED, TOO_BIG},
    live, saved,
    wire::{self, Bucket, Request},
};
use crate::AppState;
use api_types::{
    AckOutcome, DocCommand, SessionClientMessage, SessionCommand, SessionServerMessage,
    WorkspaceCommand,
};
use axum::extract::ws::{Message, WebSocket};
use futures_util::{StreamExt, stream::SplitStream};
use sessions::session::{
    Command, Control, Handle, Reply, Scope, TICKET_TTL, Use, View, ViewLane, authorize,
};
use std::{collections::BTreeMap, convert::Infallible, time::Duration};
use tokio::{
    sync::mpsc,
    time::{Instant, sleep, timeout_at},
};

/// How long a seat may say nothing before it counts as disconnected. The client's heartbeats and pings keep it alive.
const SILENCE_TIMEOUT: Duration = Duration::from_secs(25);
const CURSORS_PER_SECOND: u32 = 60;
const COMMANDS_PER_SECOND: u32 = 30;
const COMMANDS_BURST: u32 = 60;
/// A zoom or pan sends a viewport every 100 ms, kept on its own bucket so it never shares budget with other commands.
const VIEWPORTS_PER_SECOND: u32 = 30;
const VIEWPORTS_BURST: u32 = 30;
/// At most one pacing warning per lane in this window, so a flood cannot spam the log.
const PACE_WARN_INTERVAL: Duration = Duration::from_secs(5);

/// Applies what the seat sends until it leaves, breaks a rule or goes quiet. Answers go to `replies`.
pub(super) async fn run(
    state: &AppState,
    stream: &mut SplitStream<WebSocket>,
    handle: &Handle,
    replies: mpsc::Sender<SessionServerMessage>,
) -> Result<Infallible, Exit> {
    let mut cursors = Bucket::new(CURSORS_PER_SECOND, CURSORS_PER_SECOND);
    let mut commands = Pacer::new("commands", COMMANDS_PER_SECOND, COMMANDS_BURST);
    let mut viewports = Pacer::new("viewports", VIEWPORTS_PER_SECOND, VIEWPORTS_BURST);
    let mut views = ViewLane::default();
    let mut heard = Instant::now();
    loop {
        let wait = views.wait(Instant::now());
        let item = tokio::select! {
            item = timeout_at(heard + SILENCE_TIMEOUT, stream.next()) => item.map_err(|_| Exit::Gone)?,
            () = sleep(wait.unwrap_or_default()), if wait.is_some() => {
                if let Some(taken) = views.take(Instant::now()) {
                    apply_view(handle, taken);
                }
                continue;
            }
        };
        heard = Instant::now();
        let text = match item {
            None | Some(Ok(Message::Close(_))) => return Err(Exit::Gone),
            Some(Err(_)) => return Err(Exit::close(TOO_BIG, "invalid or oversized frame")),
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Binary(_))) => return Err(Exit::close(INVALID_DATA, "expected text")),
            // Pings are answered by the socket itself; both only show the peer is alive.
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
        };
        let message = serde_json::from_str::<SessionClientMessage>(&text)
            .map_err(|error| Exit::Close(INVALID_DATA, error.to_string()))?;
        match message {
            SessionClientMessage::Hello { .. } => {
                return Err(Exit::close(NOT_ALLOWED, "hello was already sent"));
            }
            SessionClientMessage::Leave => return Err(Exit::Left),
            SessionClientMessage::Cursor { at } => {
                if cursors.take() {
                    match at {
                        None => handle.move_cursor(None),
                        Some(at) => {
                            if let Some(at) = wire::clamped(at) {
                                handle.move_cursor(Some(at));
                            }
                        }
                    }
                }
            }
            SessionClientMessage::TimeSync { id, client_us } => {
                if cursors.take() {
                    let message = SessionServerMessage::TimeSyncReply {
                        id,
                        client_us,
                        server_us: state.sessions.now_us(),
                    };
                    reply(&replies, message).await?;
                }
            }
            SessionClientMessage::View { seq, view } => views.offer(seq, view),
            SessionClientMessage::CursorOptions(options) => {
                commands.pace(handle, "cursorOptions").await;
                heard = Instant::now();
                handle.set_cursor_options(options);
            }
            SessionClientMessage::Command { seq, cmd } => {
                let kind = command_kind(&cmd);
                if matches!(cmd, SessionCommand::SetViewport { .. }) {
                    viewports.pace(handle, kind).await;
                } else {
                    commands.pace(handle, kind).await;
                }
                heard = Instant::now();
                // The seat sent its waiting view first, so it applies first: a `Follow` must not be undone by it.
                if let Some(waiting) = views.flush(Instant::now()) {
                    apply_view(handle, waiting);
                }
                reply(&replies, answer(state, handle, seq, cmd).await).await?;
            }
        }
    }
}

/// Applies a view from the View lane. A refusal settles the view's sequence number inside the session; nothing else
/// to do.
fn apply_view(handle: &Handle, (seq, view): (u64, View)) {
    let _ = handle.view(view, seq);
}

/// Hands the writer an answer; it stops listening only when the connection is ending.
async fn reply(
    replies: &mpsc::Sender<SessionServerMessage>,
    message: SessionServerMessage,
) -> Result<(), Exit> {
    replies.send(message).await.map_err(|_| Exit::Gone)
}

/// Fixed-size ring of recent command kinds on one lane, formatted only when pacing warns.
struct RecentCommands {
    ring: [&'static str; 16],
    next: usize,
    len: usize,
}

impl RecentCommands {
    fn new() -> Self {
        Self {
            ring: [""; 16],
            next: 0,
            len: 0,
        }
    }

    fn record(&mut self, kind: &'static str) {
        self.ring[self.next] = kind;
        self.next = (self.next + 1) % self.ring.len();
        self.len = (self.len + 1).min(self.ring.len());
    }

    fn summary(&self) -> String {
        let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
        for &kind in &self.ring[..self.len] {
            *counts.entry(kind).or_default() += 1;
        }
        let mut pairs: Vec<_> = counts.into_iter().collect();
        pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
        pairs
            .into_iter()
            .map(|(kind, count)| format!("{kind}: {count}"))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

/// Token-bucket pacer for one command lane: logs a throttled warning with recent command kinds and waits when dry.
struct Pacer {
    lane: &'static str,
    bucket: Bucket,
    recent: RecentCommands,
    throttling: bool,
    last_warned: Option<Instant>,
}

impl Pacer {
    fn new(lane: &'static str, rate: u32, burst: u32) -> Self {
        Self {
            lane,
            bucket: Bucket::new(rate, burst),
            recent: RecentCommands::new(),
            throttling: false,
            last_warned: None,
        }
    }

    async fn pace(&mut self, handle: &Handle, kind: &'static str) {
        self.recent.record(kind);
        let wait = self.bucket.take_paced();
        if wait.is_zero() {
            self.throttling = false;
            return;
        }
        let now = Instant::now();
        let should_warn = !self.throttling
            || self
                .last_warned
                .is_none_or(|at| now.duration_since(at) >= PACE_WARN_INTERVAL);
        self.throttling = true;
        if should_warn {
            self.last_warned = Some(now);
            tracing::warn!(
                session = %handle.session(),
                seat = handle.seat().0,
                lane = self.lane,
                command = kind,
                wait_ms = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX),
                recent = %self.recent.summary(),
                "Pacing session commands over budget",
            );
        }
        sleep(wait).await;
    }
}

fn command_kind(cmd: &SessionCommand) -> &'static str {
    match cmd {
        SessionCommand::Content { command } => match command {
            DocCommand::AddItems { .. } => "addItems",
            DocCommand::AddResolved { .. } => "addResolved",
            DocCommand::OpenViewer { .. } => "openViewer",
            DocCommand::CloseViewer { .. } => "closeViewer",
            DocCommand::Resolve { .. } => "resolve",
            DocCommand::Remove { .. } => "remove",
            DocCommand::RenameItem { .. } => "renameItem",
            DocCommand::EditItem { .. } => "editItem",
            DocCommand::EditResolved { .. } => "editResolved",
            DocCommand::SetHidden { .. } => "setHidden",
            DocCommand::SetLaneMatching { .. } => "setLaneMatching",
            DocCommand::SetDerivedLane { .. } => "setDerivedLane",
            DocCommand::RenameWorkspace { .. } => "renameWorkspace",
            DocCommand::Bookmark { .. } => "bookmark",
        },
        SessionCommand::Follow => "follow",
        SessionCommand::SetViewport { .. } => "setViewport",
        SessionCommand::SetOverlay { .. } => "setOverlay",
        SessionCommand::Control { .. } => "control",
        SessionCommand::RequestTicket { .. } => "requestTicket",
        SessionCommand::Workspace { command } => match command {
            WorkspaceCommand::New => "workspace.new",
            WorkspaceCommand::Open { .. } => "workspace.open",
            WorkspaceCommand::Save { .. } => "workspace.save",
            WorkspaceCommand::Keep => "workspace.keep",
            WorkspaceCommand::Discard => "workspace.discard",
            WorkspaceCommand::ExportBookmarks { .. } => "workspace.exportBookmarks",
        },
    }
}

/// Runs one command and words the result: an `Ack`, or the `Ticket` that answers a ticket request.
async fn answer(
    state: &AppState,
    handle: &Handle,
    seq: u64,
    cmd: api_types::SessionCommand,
) -> SessionServerMessage {
    let refused = |code| SessionServerMessage::Ack {
        seq,
        outcome: AckOutcome::Refused { code },
    };
    // Before anything is looked up or validated: a seat without the grant gets the same refusal whatever it sent.
    if let Some(scope) = wire::scope(&cmd)
        && let Err(refusal) = authorize(
            &handle.state(),
            handle.seat(),
            handle.lease(),
            Use::Command(scope),
        )
    {
        return refused(refusal);
    }
    let session = handle.state();
    let defaults = live::defaults(&state.settings.state(), session.expands);
    let saved = saved::Saved::new(
        &session.doc.workspace.workspace,
        session.expands,
        super::project::audience_of(&session, handle.seat(), handle.lease()),
    );
    let (command, watch) = match wire::command(
        cmd,
        &state.plugins.handlers(),
        &state.staged,
        &handle.session().to_string(),
        &defaults,
        &state.network,
        saved,
    ) {
        Ok(Request::Session(command, watch)) => (command, watch),
        Ok(Request::Workspace(command)) => {
            let outcome = state.files.run(handle, command).await;
            return SessionServerMessage::Ack { seq, outcome };
        }
        Err(code) => return refused(code),
    };
    if matches!(command, Command::Control(Control::Share { .. }))
        && authorize(
            &handle.state(),
            handle.seat(),
            handle.lease(),
            Use::Command(Scope::Control),
        )
        .is_ok()
    {
        // The link must point somewhere by the time the owner is told sharing is on.
        state.hosting.open().await;
    }
    match handle.command(command) {
        Ok(Reply::Done) => {
            // The item exists now: its files are watched from what they were when it was resolved.
            if let Some((item, watch)) = watch.map(|boxed| *boxed) {
                state.sessions.record_sources(handle.session(), item, watch);
            }
            SessionServerMessage::Ack {
                seq,
                outcome: AckOutcome::Ok,
            }
        }
        Ok(Reply::Ticket(ticket)) => SessionServerMessage::Ticket {
            seq,
            ticket: ticket.to_string(),
            expires_ms: u64::try_from(TICKET_TTL.as_millis()).unwrap_or(u64::MAX),
        },
        Err(refusal) => refused(refusal),
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod label_tests;
#[cfg(test)]
mod url_tests;
