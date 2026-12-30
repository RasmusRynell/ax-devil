//! The streaming half of a playback session: once the video is open, tell the viewer about the entry, then apply its
//! windows and lane policies and send the frames in the windows and the lanes' data for them: Sample Items and Frame
//! Maps, nearest the playhead first, interleaved with the frames by the same rank.

use super::{
    End, Flow, Incoming, Outbox, Outgoing,
    cached::CachedFeed,
    catalogs::CatalogFeed,
    delivery::{encode, encode_failure},
    encoded::EncodedFeeder,
    export::Exports,
    file_scope::{self, FileScopes},
    gate::Gate,
    inspect::Inspections,
    lanes::{LaneEvent, Lanes},
    next_client,
    prepare::Preparing,
    setup::Setup,
    stopped, text,
    wire::Wire,
};
use crate::video_sources::video_location;
use api_types::{
    Audience,
    playback::{ClientMessage, Direction as WireDirection, Want as WireWant, envelope},
};
use axum::extract::ws::Message;
use foundation::{ErrorCode, FrameFailure, HostPath, UserError};
use futures_util::stream::{FuturesOrdered, StreamExt};
use playback::{Delivery, Direction, Priority, Session, Want};
use std::{future::Future, pin::Pin, time::Duration};
use tokio::{sync::watch, time::MissedTickBehavior};

/// Maximum concurrent JPEG encodes per viewer so a 1080p@50fps remote stream saturates multiple cores
/// instead of serializing behind one frame's encode time.
const MAX_IN_FLIGHT_ENCODES: usize = 4;

/// Before the viewer's first `Want`, which follows its Timeline within a round trip, it gets this many frames around
/// the one it opened on.
const INITIAL_BEHIND: u32 = 4;
const INITIAL_AHEAD: u32 = 4;
/// How often a stream judges again what its viewer may have, so a follower's window moves with the presenter's clock.
const REJUDGE: Duration = Duration::from_millis(100);

/// What the session sends next: notices first, then whichever of a lane's data and the next frame ranks first.
enum Next {
    Catalog(Outgoing),
    Inspection(Outgoing),
    Export(Outgoing),
    FileScope(file_scope::Reply),
    /// The cache is due to be looked at.
    Cached,
    Lane(LaneEvent),
    /// `None` when the session or its source closed.
    Delivery(Option<Delivery>),
    /// One pre-serialized compressed video packet from the shared GOP cache.
    EncodedPacket(Result<(u64, Message), UserError>),
}

/// An open entry's session.
struct Playing<'a, I> {
    session: &'a mut Session,
    encoded: Option<EncodedFeeder>,
    /// What the viewer asked for, before the authority limits it.
    asked: Want,
    /// The window driving server decoding, absent while the viewer receives encoded packets.
    decoded: Option<Want>,
    gate: Gate,
    lanes: Lanes,
    catalogs: CatalogFeed,
    inspections: Inspections,
    exports: Exports,
    file_scopes: FileScopes,
    cached: CachedFeed,
    preparing: Preparing<'a>,
    incoming: &'a mut I,
    outbox: &'a Outbox,
    closing: &'a mut watch::Receiver<bool>,
    /// The video's file, which the errors that end the session name when the layer that failed did not.
    location: HostPath,
    audience: Audience,
    wire: Wire,
    last: u64,
    failures: u32,
    /// The data frames after and before the playhead the viewer asked for last.
    data: (u32, u32),
}

/// Tells the viewer about the entry, then applies its messages and sends what it has room for until it leaves.
pub(super) async fn stream(
    session: &mut Session,
    setup: Setup<'_>,
    incoming: &mut impl Incoming,
    outbox: &Outbox,
    closing: &mut watch::Receiver<bool>,
    gate: Gate,
) -> Flow<()> {
    // What the viewer is told comes from the source it joined, which can be older than this open.
    let spec = session.spec();
    let timeline = spec.timeline.clone();
    let last = timeline.last();
    let location = video_location(&setup.entry.video);
    gate.open(timeline.clone());
    let lanes = Lanes::open(&setup, timeline.clone(), location.clone());
    let catalogs = CatalogFeed::new(setup.library, setup.audience, setup.session);
    let opened = text(&setup.opened_message(&timeline, spec.frame_bytes as u64, &lanes, &catalogs));
    let encoded = setup.gop_cache.map(|cache| EncodedFeeder::new(cache, last));
    // The overlays stop with `Playing`, which goes when the session ends, a revoked one included.
    let mut playing = Playing {
        session,
        encoded,
        asked: Want {
            playhead: setup.start_frame.unwrap_or(0).min(last),
            ahead: INITIAL_AHEAD,
            behind: INITIAL_BEHIND,
            direction: Direction::Forward,
            priority: Priority::default(),
        },
        decoded: None,
        gate: gate.clone(),
        lanes,
        catalogs,
        inspections: Inspections::new(gate.inspection_permission()),
        exports: Exports::new(setup.entry, setup.audience, setup.exports, setup.videos),
        file_scopes: FileScopes::new(setup.audience),
        cached: CachedFeed::new(),
        preparing: Preparing::new(
            setup.content,
            setup.preparer,
            setup.settings,
            setup.admission,
        ),
        incoming,
        outbox,
        closing,
        location,
        audience: setup.audience,
        wire: setup.wire,
        last,
        failures: 0,
        data: (INITIAL_AHEAD, INITIAL_BEHIND),
    };
    // Decoding starts at the first frame the viewer shows while the messages below are on their way.
    playing.refresh()?;
    playing.send(opened).await?;
    playing
        .send(Message::Binary(envelope::timeline(&timeline)))
        .await?;
    playing.pump().await
}

impl<I: Incoming> Playing<'_, I> {
    /// Rejudge the latest window even without a new request. Only an independent viewer may see GOP pre-roll.
    fn set_window(&mut self, asked: Option<Want>) -> Flow<()> {
        if let Some(want) = asked {
            self.asked = want;
        }
        let (applied, own) = self.gate.demand(self.asked)?;
        let refused = self.gate.take_refused();
        if let Some(feeder) = self.encoded.as_mut().filter(|_| own) {
            // A brief switch to Follow can drop queued packets even if the latest authority is already Own.
            if self.decoded.take().is_some() || refused {
                self.session.clear_want();
                feeder.reset();
            }
            feeder.set_want(applied);
        } else if asked.is_some() || self.decoded != Some(applied) {
            self.session.want(applied);
            self.decoded = Some(applied);
        }
        self.lanes.follow(applied, self.data);
        self.file_scopes
            .authority(self.lanes.overlays(), own, refused);
        Ok(())
    }

    /// Reuse the lease and its pending window so exports, inspections and the viewer's clock survive decoder failure.
    fn fallback_to_jpeg(&mut self) -> Flow<()> {
        if self.encoded.take().is_some() {
            self.refresh()?;
        }
        Ok(())
    }

    /// Judges the viewer's last want again, after the authority changed or as the presenter's clock moves, then
    /// gives the overlays back the data the writer dropped, which they offer again inside the window now.
    fn refresh(&mut self) -> Flow<()> {
        self.set_window(None)?;
        for event in self.gate.take_rejected() {
            self.lanes.undelivered(&event);
        }
        Ok(())
    }

    /// Handles what the viewer sent once its video is open: windows apply as its authority allows them, lane policies
    /// apply to their lanes, catalog requests are answered, anything else ends the session.
    fn apply(&mut self, message: Option<Result<ClientMessage, UserError>>) -> Flow<()> {
        match message {
            Some(Ok(ClientMessage::Want(wire))) => {
                self.data = (wire.data_ahead, wire.data_behind);
                self.set_window(Some(want(wire)))
            }
            Some(Ok(ClientMessage::FallbackToJpeg)) => self.fallback_to_jpeg(),
            Some(Ok(ClientMessage::LanePolicy {
                lane,
                revision,
                policy,
                subscribed,
            })) => self.lanes.policy(lane, revision, policy, subscribed),
            Some(Ok(ClientMessage::Prepare { entry, lanes })) => {
                self.preparing.ask(entry.as_deref(), &lanes);
                Ok(())
            }
            Some(Ok(ClientMessage::Catalog { id, replace })) => {
                self.catalogs.ask(id, replace.as_deref());
                Ok(())
            }
            Some(Ok(
                message @ (ClientMessage::Inspect { .. }
                | ClientMessage::InspectRelease(_)
                | ClientMessage::InspectContinue(_)
                | ClientMessage::InspectFields { .. }),
            )) => {
                self.inspections
                    .handle(message, |source, revision, sample| {
                        self.lanes
                            .overlays()
                            .inspect_target(source, revision, u64::from(sample))
                    });
                Ok(())
            }
            Some(Ok(ClientMessage::Open { .. })) => Err(End::Failed(UserError::new(
                ErrorCode::ProtocolViolation,
                "The video is already open",
            ))),
            Some(Ok(ClientMessage::Live { .. })) => Err(End::Failed(UserError::new(
                ErrorCode::ProtocolViolation,
                "A recording has no live feed",
            ))),
            Some(Ok(ClientMessage::Export(request))) => {
                self.exports
                    .start(request, self.lanes.overlays(), &self.catalogs, self.last);
                Ok(())
            }
            Some(Ok(ClientMessage::CancelExport { job })) => {
                self.exports.cancel(job);
                Ok(())
            }
            Some(Err(error)) => Err(End::Failed(error)),
            Some(Ok(ClientMessage::FileQuery(wire))) => {
                self.file_scopes
                    .ask(self.lanes.overlays(), self.gate.is_own(), wire)
            }
            Some(Ok(ClientMessage::Differences(wire))) => {
                self.file_scopes
                    .ask_differences(self.lanes.overlays(), self.gate.is_own(), wire)
            }
            Some(Ok(ClientMessage::Appearances(wire))) => {
                self.file_scopes
                    .ask_appearances(self.lanes.overlays(), self.gate.is_own(), wire)
            }
            Some(Ok(ClientMessage::EventQuery(wire))) => self.file_scopes.ask_events(
                self.lanes.overlays(),
                self.gate.is_own(),
                file_scope::EventsAsk::List(wire),
            ),
            Some(Ok(ClientMessage::FindEvent(wire))) => self.file_scopes.ask_events(
                self.lanes.overlays(),
                self.gate.is_own(),
                file_scope::EventsAsk::Find(wire),
            ),
            Some(Ok(ClientMessage::Event(wire))) => self.file_scopes.ask_events(
                self.lanes.overlays(),
                self.gate.is_own(),
                file_scope::EventsAsk::Detail(wire),
            ),
            Some(Ok(ClientMessage::EventRelease { lane })) => {
                self.file_scopes.release_event(self.lanes.overlays(), lane)
            }
            Some(Ok(ClientMessage::FileRelease { lane })) => {
                self.file_scopes.release(self.lanes.overlays(), lane)
            }
            Some(Ok(ClientMessage::Close)) | None => Err(End::Closed),
        }
    }

    /// Sends `message` once the outbox has room, while still hearing from the viewer and the backend: a viewer that
    /// stopped reading cannot keep an ended session waiting.
    async fn send(&mut self, message: Message) -> Flow<()> {
        loop {
            tokio::select! {
                reserved = self.outbox.reserve() => {
                    reserved.map_err(|_| End::Closed)?.send(message.into());
                    return Ok(());
                }
                client = next_client(self.incoming) => self.apply(client)?,
                () = self.gate.changed() => self.refresh()?,
                () = stopped(self.closing) => return Err(End::Closed),
            }
        }
    }

    /// Applies the viewer's messages and sends what its video and overlays produce until the session ends.
    async fn pump(&mut self) -> Flow<()> {
        type FrameEncode = Pin<Box<dyn Future<Output = (u64, Result<Message, UserError>)> + Send>>;

        let outbox = self.outbox;
        let mut room = None;
        let mut in_flight: FuturesOrdered<FrameEncode> = FuturesOrdered::new();
        // A presenter's clock moves without a message, so what the viewer may have is judged again.
        let mut clock = tokio::time::interval(REJUDGE);
        clock.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            // Before anything is delivered, a change of authority narrows what the session is asked for.
            if self.gate.has_changed() {
                self.refresh()?;
            }
            tokio::select! {
                message = next_client(self.incoming) => self.apply(message)?,
                // Room in the outbox is taken before a message is, so the message sent is the best one at that moment.
                reserved = outbox.reserve(), if room.is_none() => {
                    room = Some(reserved.map_err(|_| End::Closed)?);
                }
                Some((sequence_id, result)) = in_flight.next(), if room.is_some() && !in_flight.is_empty() => {
                    let outgoing = match result {
                        Ok(message) => Outgoing::frame(message, sequence_id),
                        Err(error) => encode_failure(
                            FrameFailure {
                                sequence_id,
                                error: error.at(self.location.clone()),
                            },
                            self.audience,
                            &mut self.failures,
                        ),
                    };
                    if let Some(room) = room.take() {
                        room.send(outgoing);
                    }
                }
                next = next(
                    self.session,
                    self.encoded.as_mut().filter(|_| self.decoded.is_none()),
                    &mut self.catalogs,
                    &mut self.inspections,
                    &mut self.exports,
                    &mut self.file_scopes,
                    &mut self.cached,
                    &mut self.lanes,
                ), if room.is_some() && in_flight.len() < MAX_IN_FLIGHT_ENCODES => {
                    match next {
                        Next::Delivery(Some(Delivery::Frame(frame))) if self.wire == Wire::Jpeg => {
                            let sequence_id = frame.id().sequence_id;
                            let last = sequence_id == self.last;
                            let wire = self.wire;
                            in_flight.push_back(Box::pin(async move {
                                let result = wire.message(&frame, last).await;
                                (sequence_id, result)
                            }));
                        }
                        other => {
                            if let Some(message) = self.encode(other).await?
                                && let Some(room) = room.take()
                            {
                                room.send(message);
                            }
                        }
                    }
                }
                () = stopped(self.closing) => return Err(End::Closed),
                () = self.gate.changed() => self.refresh()?,
                _ = clock.tick(), if self.gate.needs_clock_tick() => self.refresh()?,
                // The setting may have changed since the viewer asked.
                () = self.preparing.settings_changed() => self.preparing.follow(),
            }
        }
    }

    /// The message for what the session produced, if it is one.
    async fn encode(&mut self, next: Next) -> Flow<Option<Outgoing>> {
        match next {
            Next::Catalog(message) | Next::Inspection(message) | Next::Export(message) => {
                Ok(Some(message))
            }
            Next::FileScope(reply) => Ok(Some(reply.outgoing())),
            Next::Cached => Ok(self.cached.message(self.session.cached())),
            Next::Lane(event) => Ok(self.lanes.encode(event)),
            Next::Delivery(delivery) => {
                let delivery = delivery.ok_or(End::Closed)?;
                encode(
                    delivery,
                    self.wire,
                    self.last,
                    &self.location,
                    self.audience,
                    &mut self.failures,
                )
                .await
                .map(Some)
            }
            Next::EncodedPacket(result) => match result {
                Ok((sequence_id, message)) => Ok(Some(Outgoing::encoded(message, sequence_id))),
                Err(error) => {
                    tracing::warn!(
                        "Falling back to JPEG after a packet read failed: {}",
                        error.reason
                    );
                    self.fallback_to_jpeg()?;
                    Ok(None)
                }
            },
        }
    }
}

async fn next_video(session: &mut Session, encoded: Option<&mut EncodedFeeder>) -> Next {
    if let Some(feeder) = encoded {
        Next::EncodedPacket(feeder.next_packet().await)
    } else {
        Next::Delivery(session.next_delivery().await)
    }
}

/// Send notices and cache updates first, then compare the next video and lane ranks. Ties favor lane data.
// The feeds are polled in one select. Bundling them would borrow all of `self`.
#[allow(clippy::too_many_arguments)]
async fn next(
    session: &mut Session,
    encoded: Option<&mut EncodedFeeder>,
    catalogs: &mut CatalogFeed,
    inspections: &mut Inspections,
    exports: &mut Exports,
    file_scopes: &mut FileScopes,
    cached: &mut CachedFeed,
    lanes: &mut Lanes,
) -> Next {
    let rank = match &encoded {
        Some(feeder) => feeder.next_rank(),
        None => session.next_rank(),
    };
    tokio::select! {
        biased;
        message = catalogs.next() => Next::Catalog(message),
        message = inspections.next() => Next::Inspection(message),
        message = exports.next() => Next::Export(message),
        reply = file_scopes.next() => Next::FileScope(reply),
        () = cached.tick() => Next::Cached,
        event = lanes.next(rank) => Next::Lane(event),
        video = next_video(session, encoded) => video,
    }
}

pub(super) fn want(wire: WireWant) -> Want {
    Want {
        playhead: wire.playhead,
        ahead: wire.ahead,
        behind: wire.behind,
        direction: match wire.direction {
            WireDirection::Forward => Direction::Forward,
            WireDirection::Backward => Direction::Backward,
        },
        priority: Priority::default(),
    }
}
