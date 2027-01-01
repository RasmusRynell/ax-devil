//! Enforcing a connection's [`Authority`] on its socket: revocation ends the stream and closes it with
//! [`REVOKED`]; what a viewer asks for, and every frame and frame overlay sent to it, is bounded by [`clamp_demand`]
//! as the authority is now.

use super::{End, Flow};
use axum::extract::ws::{CloseFrame, Message};
use foundation::Timeline;
use overlays::OverlayEvent;
use playback::{Authority, Direction, Priority, Want, clamp_demand};
use std::{
    ops::RangeInclusive,
    sync::{
        Arc, Mutex, OnceLock, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::{Notify, watch};

/// The close code of a stream whose authority was revoked: the viewer must not reconnect on its own.
pub(super) const REVOKED: u16 = 4403;

/// The close code of a socket whose ticket was unknown, used, expired or unreadable.
pub(super) const REFUSED: u16 = 4401;

/// The message that closes a socket whose ticket was not valid.
pub(super) fn refused_close() -> Message {
    Message::Close(Some(CloseFrame {
        code: REFUSED,
        reason: "ticket not valid".into(),
    }))
}

/// The message that closes a revoked stream.
pub(super) fn revoked_close() -> Message {
    Message::Close(Some(CloseFrame {
        code: REVOKED,
        reason: "revoked".into(),
    }))
}

/// What the writer withheld because the authority no longer reached it, until the stream gives it back: data to the
/// overlays, and whether an encoded packet or a File scope answer needed whole-file access.
#[derive(Default)]
struct Rejected {
    data: Mutex<Vec<OverlayEvent>>,
    whole_file: AtomicBool,
    wake: Notify,
}

/// The authority over one open video: what its viewer may ask for, judged against the server clock the presenter's
/// clock intents are stamped in. Clones judge queued frames against the same timeline and authority.
#[derive(Clone)]
pub(super) struct Gate {
    authority: watch::Receiver<Authority>,
    inspection: Arc<dyn Fn() -> bool + Send + Sync>,
    now_us: Arc<dyn Fn() -> i64 + Send + Sync>,
    timeline: Arc<OnceLock<Timeline>>,
    rejected: Arc<Rejected>,
}

impl Gate {
    /// A gate on `authority`. `now_us` is the server's clock in microseconds, the one the Session service keeps.
    pub(super) fn new(
        authority: watch::Receiver<Authority>,
        now_us: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        Self {
            authority,
            inspection: Arc::new(|| true),
            now_us: Arc::new(now_us),
            timeline: Arc::default(),
            rejected: Arc::default(),
        }
    }

    /// Attaches the lease's current object-detail permission.
    pub(super) fn with_inspection(
        mut self,
        permission: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Self {
        self.inspection = permission;
        self
    }

    /// A live permission reader for the inspection worker.
    pub(super) fn inspection_permission(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        let gate = self.clone();
        Arc::new(move || gate.can_inspect())
    }

    /// Whether inspection is currently permitted for this stream.
    pub(super) fn can_inspect(&self) -> bool {
        !self.is_revoked() && (self.inspection)()
    }

    /// Tells the gate which video it judges. Wants and frames are judged against its timeline.
    pub(super) fn open(&self, timeline: Timeline) {
        let _ = self.timeline.set(timeline);
    }

    /// Whether the authority is revoked. A holder that went away without revoking counts as revoked: no one can
    /// vouch for the stream any more.
    pub(super) fn is_revoked(&self) -> bool {
        self.authority.has_changed().is_err()
            || matches!(*self.authority.borrow(), Authority::Revoked)
    }

    /// Whether this viewer's allowed window advances with wall-clock time (only true for a playing follower).
    pub(super) fn needs_clock_tick(&self) -> bool {
        matches!(
            *self.authority.borrow(),
            Authority::Follow { intent } if intent.playing
        )
    }

    /// Whether the viewer chooses its own frames, which alone reaches the whole of a file.
    pub(super) fn is_own(&self) -> bool {
        matches!(*self.authority.borrow(), Authority::Own { .. })
    }

    /// File answers and encoded packets require the whole file. A packet must also name an existing frame.
    pub(super) fn admits_file(&self, frames: Option<&RangeInclusive<u64>>) -> bool {
        self.is_own()
            && frames.is_none_or(|frames| {
                self.timeline.get().is_some_and(|timeline| {
                    *frames.start() <= timeline.last() && *frames.end() <= timeline.last()
                })
            })
    }

    /// Whether the viewer may be sent every one of `frames` now. What a viewer may have is one run of frames, so
    /// the ends decide, both against the one authority and clock this reads.
    pub(super) fn admits(&self, frames: &RangeInclusive<u64>) -> bool {
        let Some(timeline) = self.timeline.get() else {
            return false;
        };
        let authority = *self.authority.borrow();
        let now = (self.now_us)();
        let admits = |frame| {
            let one = Want {
                playhead: frame,
                ahead: 0,
                behind: 0,
                direction: Direction::Forward,
                priority: Priority::default(),
            };
            clamp_demand(&authority, timeline, now, one)
                .is_some_and(|allowed| allowed.playhead == frame)
        };
        admits(*frames.start()) && admits(*frames.end())
    }

    /// Records data the writer dropped, and wakes [`changed`](Self::changed) so the stream gives it back.
    pub(super) fn reject(&self, data: OverlayEvent) {
        self.rejected
            .data
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(data);
        self.rejected.wake.notify_one();
    }

    /// Wake the stream to replay a refused file answer or interrupted GOP if the viewer owns again by then.
    pub(super) fn refuse_whole_file(&self) {
        self.rejected.whole_file.store(true, Ordering::Release);
        self.rejected.wake.notify_one();
    }

    /// Whether the writer refused whole-file access since this was last called.
    pub(super) fn take_refused(&self) -> bool {
        self.rejected.whole_file.swap(false, Ordering::AcqRel)
    }

    /// The data the writer dropped since this was last called.
    pub(super) fn take_rejected(&self) -> Vec<OverlayEvent> {
        std::mem::take(
            &mut *self
                .rejected
                .data
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        )
    }

    /// Judges both the frame window and access to whole GOPs against one reading of the authority.
    pub(super) fn demand(&mut self, asked: Want) -> Flow<(Want, bool)> {
        if self.authority.has_changed().is_err() {
            return Err(End::Revoked);
        }
        let authority = *self.authority.borrow_and_update();
        let timeline = self.timeline.get().ok_or(End::Closed)?;
        let want =
            clamp_demand(&authority, timeline, (self.now_us)(), asked).ok_or(End::Revoked)?;
        Ok((want, matches!(authority, Authority::Own { .. })))
    }

    /// Whether the authority changed since the session was last given a want.
    pub(super) fn has_changed(&self) -> bool {
        self.authority.has_changed().unwrap_or(true)
    }

    /// Resolves when the authority changes, its holder goes away or the writer withheld something.
    pub(super) async fn changed(&mut self) {
        tokio::select! {
            _ = self.authority.changed() => {}
            () = self.rejected.wake.notified() => {}
        }
    }

    /// Resolves once the authority is revoked. An error means the holder is gone, which is a revocation too.
    pub(super) async fn revoked(&mut self) {
        let _ = self
            .authority
            .wait_for(|authority| matches!(authority, Authority::Revoked))
            .await;
    }
}
