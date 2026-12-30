//! The writer half of a Session socket: `Welcome`, then the Doc, the seat's part, the roster and the cursors as they
//! change, and the pings and heartbeats that show the link is up. It never waits on the reader, so a stalled send
//! cannot hold up incoming messages.
//!
//! The feed keeps only the latest state, so a slow client skips intermediate revisions. Whatever it receives is
//! consistent: the Doc comes before any `Seat` whose `doc_rev` is newer, so a view never points at a Doc the client
//! has not got.

use super::exit::{Exit, send, send_frame};
use super::topics::Topics;
use crate::AppState;
use api_types::{Audience, SeatAccess, SessionServerMessage, SharingInfo, Topic};
use axum::extract::ws::{Message, Utf8Bytes};
use futures_util::Sink;
use sessions::{
    EndReason, SeatMode,
    session::{Can, Change, Doc, Handle, RosterEntry, SeatKind, SessionState, View, can},
};
use std::{
    convert::Infallible,
    sync::{Arc, Mutex, OnceLock, PoisonError, Weak},
    time::Duration,
};
use tokio::{
    sync::{OnceCell, mpsc, watch},
    time::{Instant, MissedTickBehavior, interval_at},
};

/// How many recent shared wire payloads to keep cached across concurrent sessions.
const WIRE_CACHE_SLOTS: usize = 32;

struct CachedDoc {
    doc: Weak<Doc>,
    doc_rev: u64,
    audience: Audience,
    plugins_rev: Option<u64>,
    payload: Arc<OnceCell<Utf8Bytes>>,
}

struct CachedRoster {
    roster: Weak<Vec<RosterEntry>>,
    payload: Arc<OnceCell<Utf8Bytes>>,
}

/// Caches serialized `Doc` and `Roster` JSON as ref-counted `Utf8Bytes` so 250+ guests viewing the same session
/// project and serialize each revision once (single-flight via `OnceCell`) instead of per guest. Keyed by `Weak<Doc>`
/// so unrelated seat joins or view updates never invalidate the Doc cache, and expired entries never retain memory.
struct WireCache {
    docs: Mutex<Vec<CachedDoc>>,
    rosters: Mutex<Vec<CachedRoster>>,
}

impl WireCache {
    fn global() -> &'static Self {
        static CACHE: OnceLock<WireCache> = OnceLock::new();
        CACHE.get_or_init(|| Self {
            docs: Mutex::new(Vec::with_capacity(WIRE_CACHE_SLOTS)),
            rosters: Mutex::new(Vec::with_capacity(WIRE_CACHE_SLOTS)),
        })
    }

    async fn doc(
        &self,
        doc: &Arc<Doc>,
        doc_rev: u64,
        audience: Audience,
        plugins_rev: Option<u64>,
        build: impl FnOnce() -> Result<String, Exit>,
    ) -> Result<Utf8Bytes, Exit> {
        let key = Arc::downgrade(doc);
        let cell = {
            let mut cache = self.docs.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(hit) = cache.iter().find(|entry| {
                entry.doc_rev == doc_rev
                    && entry.audience == audience
                    && entry.plugins_rev == plugins_rev
                    && entry.doc.strong_count() > 0
                    && Weak::ptr_eq(&entry.doc, &key)
            }) {
                Arc::clone(&hit.payload)
            } else {
                cache.retain(|entry| entry.doc.strong_count() > 0);
                if cache.len() >= WIRE_CACHE_SLOTS {
                    cache.remove(0);
                }
                let cell = Arc::new(OnceCell::new());
                cache.push(CachedDoc {
                    doc: key,
                    doc_rev,
                    audience,
                    plugins_rev,
                    payload: Arc::clone(&cell),
                });
                cell
            }
        };
        cell.get_or_try_init(|| async move { build().map(Utf8Bytes::from) })
            .await
            .cloned()
    }

    async fn roster(
        &self,
        roster: &Arc<Vec<RosterEntry>>,
        build: impl FnOnce() -> Result<String, Exit>,
    ) -> Result<Utf8Bytes, Exit> {
        let key = Arc::downgrade(roster);
        let cell = {
            let mut cache = self.rosters.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(hit) = cache
                .iter()
                .find(|entry| entry.roster.strong_count() > 0 && Weak::ptr_eq(&entry.roster, &key))
            {
                Arc::clone(&hit.payload)
            } else {
                cache.retain(|entry| entry.roster.strong_count() > 0);
                if cache.len() >= WIRE_CACHE_SLOTS {
                    cache.remove(0);
                }
                let cell = Arc::new(OnceCell::new());
                cache.push(CachedRoster {
                    roster: key,
                    payload: Arc::clone(&cell),
                });
                cell
            }
        };
        cell.get_or_try_init(|| async move { build().map(Utf8Bytes::from) })
            .await
            .cloned()
    }
}

/// How often the server pings.
const PING_INTERVAL: Duration = Duration::from_secs(10);
/// How often the server sends `Heartbeat`, for browsers that cannot see pings.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);

/// What this seat sees besides the Doc, so a state that changed only for other seats sends nothing.
#[derive(PartialEq)]
struct Mine {
    doc_rev: u64,
    presenter_rev: u64,
    presenter_by: Option<u32>,
    access: SeatAccess,
    can: Can,
    mode: SeatMode,
    sharing: Option<SharingInfo>,
    view: View,
    views_done: u64,
}

/// What one socket has sent of the session.
struct Sent {
    doc_rev: Option<u64>,
    /// The plugins' revision whose frontends the Doc sent carries; `None` when it carries none.
    plugin_views: Option<u64>,
    mine: Option<Mine>,
}

/// Sends what the seat should see until the session ends for it, the link breaks or `replies` closes.
/// `replies` carries the answers the reader has for its client.
pub(super) async fn run<S: Sink<Message> + Unpin>(
    state: &AppState,
    sink: &mut S,
    handle: &Handle,
    mut replies: mpsc::Receiver<SessionServerMessage>,
    owner: bool,
) -> Result<Infallible, Exit> {
    let mut feed = handle.feed();
    let mut cursors = handle.cursors();
    let mut roster = handle.roster();
    let first = match feed.current() {
        Change::State(first) => first,
        Change::Ended(reason) => return Err(Exit::Ended(reason)),
    };
    let seat = first.seats.get(&handle.seat());
    let audience = super::project::audience_of(&first, handle.seat(), handle.lease());
    let welcome = SessionServerMessage::Welcome {
        session: handle.session().to_string(),
        seat: handle.seat().0,
        resume: handle.resume_token().to_string(),
        views_done: seat.map_or(0, |seat| seat.views_done),
        server_us: state.sessions.now_us(),
    };
    send(sink, &welcome).await?;
    let mut sent = Sent {
        doc_rev: None,
        plugin_views: None,
        mine: None,
    };
    // An Owner's connection is told every topic's revision now, for a change made since the page read it, and again
    // with each change. Every topic's routes are the Owner's, so a Guest's connection is never told.
    let mut topics = owner.then(|| Topics::of(state));
    if let Some(topics) = &mut topics {
        for topic in Topic::ALL {
            let revision = topics.revision(topic);
            send(sink, &SessionServerMessage::Changed { topic, revision }).await?;
        }
    }
    // Subscribe before the initial Guest projection so a plugin reload in between is not missed.
    let mut plugins = state.plugins.revisions();
    send_parts(state, sink, handle, &first, audience, &mut sent).await?;
    send_roster(sink, &mut roster).await?;

    let ticker = |period: Duration| {
        let mut ticker = interval_at(Instant::now() + period, period);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        ticker
    };
    let mut heartbeat = ticker(HEARTBEAT_INTERVAL);
    let mut ping = ticker(PING_INTERVAL);
    let mut cursors_open = true;
    let mut latest = first;
    loop {
        tokio::select! {
            change = feed.next() => match change {
                Change::State(next) => {
                    send_parts(state, sink, handle, &next, audience, &mut sent).await?;
                    latest = next;
                }
                Change::Ended(reason) => return Err(Exit::Ended(reason)),
            },
            // Only a Guest's Doc carries plugin frontends; the plugins outlive every session.
            changed = plugins.changed(), if !owner => {
                if changed.is_ok() {
                    send_parts(state, sink, handle, &latest, audience, &mut sent).await?;
                }
            },
            changed = roster.changed() => {
                // The roster's sender lives as long as the session; without it the session ended and the feed says so.
                if changed.is_ok() {
                    send_roster(sink, &mut roster).await?;
                }
            },
            topic = next_topic(&mut topics) => {
                let Some(topics) = &mut topics else { continue };
                let revision = topics.revision(topic);
                send(sink, &SessionServerMessage::Changed { topic, revision }).await?;
            },
            reply = replies.recv() => match reply {
                Some(reply) => send(sink, &reply).await?,
                None => return Err(Exit::Gone),
            },
            event = cursors.recv(), if cursors_open => match event {
                Some(event) => {
                    let message = SessionServerMessage::Cursor {
                        participant: event.participant.0,
                        at: event.at,
                    };
                    send(sink, &message).await?;
                }
                // The session ended; its feed says so.
                None => cursors_open = false,
            },
            _ = heartbeat.tick() => {
                let message = SessionServerMessage::Heartbeat { server_us: state.sessions.now_us() };
                send(sink, &message).await?;
            },
            _ = ping.tick() => send_frame(sink, Message::Ping(Vec::new().into())).await?,
        }
    }
}

/// The Doc, if it changed since the last one sent, then this seat's part, if that changed.
async fn send_parts<S: Sink<Message> + Unpin>(
    state: &AppState,
    sink: &mut S,
    handle: &Handle,
    session: &Arc<SessionState>,
    audience: Audience,
    sent: &mut Sent,
) -> Result<(), Exit> {
    let Some(seat) = session.seats.get(&handle.seat()) else {
        return Err(Exit::Ended(EndReason::Stopped));
    };
    let owner = matches!(seat.kind, SeatKind::Owner);
    let plugin_views = session
        .sharing
        .as_ref()
        .is_some_and(|sharing| sharing.plugin_views);
    let plugins_rev = (plugin_views && !owner).then(|| *state.plugins.revisions().borrow());
    if sent.doc_rev != Some(session.doc_rev) || sent.plugin_views != plugins_rev {
        let payload = WireCache::global()
            .doc(&session.doc, session.doc_rev, audience, plugins_rev, || {
                let frontends = plugins_rev.map(|_| state.plugins.guest_frontends());
                let doc = super::project::project(
                    &session.doc,
                    super::project::ProjectOptions {
                        audience,
                        plugin_frontends: frontends.as_deref(),
                    },
                );
                let message = SessionServerMessage::Doc {
                    doc_rev: session.doc_rev,
                    doc,
                };
                serde_json::to_string(&message).map_err(|error| {
                    tracing::error!("Cannot encode a session Doc message: {error}");
                    Exit::Gone
                })
            })
            .await?;
        send_frame(sink, Message::Text(payload)).await?;
        sent.doc_rev = Some(session.doc_rev);
        sent.plugin_views = plugins_rev;
    }
    let mine = Mine {
        doc_rev: session.doc_rev,
        presenter_rev: session.presenter_rev,
        presenter_by: session.presenter_by.map(|seat| seat.0),
        access: match (&seat.kind, &session.sharing) {
            (SeatKind::Owner, _) => SeatAccess::Owner,
            (SeatKind::Guest { .. }, Some(sharing)) => sharing.access.into(),
            // A Guest never outlives its sharing; if it somehow did, watching is the least it could do.
            (SeatKind::Guest { .. }, None) => SeatAccess::Watch,
        },
        // A seat the table no longer knows can do nothing; the feed ends it next.
        can: can(session, handle.seat(), seat.lease).unwrap_or_default(),
        mode: seat.mode(),
        sharing: session.sharing.as_ref().map(|sharing| SharingInfo {
            access: sharing.access,
            // Only an Owner seat holds the link.
            link: owner
                .then(|| state.hosting.join_url(&sharing.link))
                .flatten(),
            link_problem: owner.then(|| state.hosting.link_problem()).flatten(),
            plugin_views: sharing.plugin_views,
        }),
        view: {
            let view = (**seat.view.as_ref().unwrap_or(&session.presenter)).clone();
            if owner {
                view
            } else {
                view.for_guest(plugin_views)
            }
        },
        views_done: seat.views_done,
    };
    if sent.mine.as_ref() == Some(&mine) {
        return Ok(());
    }
    let message = SessionServerMessage::Seat {
        rev: session.revision,
        doc_rev: mine.doc_rev,
        presenter_rev: mine.presenter_rev,
        presenter_by: mine.presenter_by,
        access: mine.access,
        can: mine.can,
        mode: mine.mode,
        sharing: mine.sharing.clone(),
        view: mine.view.clone(),
        views_done: mine.views_done,
    };
    send(sink, &message).await?;
    sent.mine = Some(mine);
    Ok(())
}

/// The next topic that changed, or never when this connection is not told.
async fn next_topic(topics: &mut Option<Topics>) -> Topic {
    match topics {
        Some(topics) => topics.changed().await,
        None => std::future::pending().await,
    }
}

async fn send_roster<S: Sink<Message> + Unpin>(
    sink: &mut S,
    roster: &mut watch::Receiver<Arc<Vec<RosterEntry>>>,
) -> Result<(), Exit> {
    let current = Arc::clone(&*roster.borrow_and_update());
    let payload = WireCache::global()
        .roster(&current, || {
            let message = SessionServerMessage::Roster {
                participants: (*current).clone(),
            };
            serde_json::to_string(&message).map_err(|error| {
                tracing::error!("Cannot encode a session Roster message: {error}");
                Exit::Gone
            })
        })
        .await?;
    send_frame(sink, Message::Text(payload)).await
}
