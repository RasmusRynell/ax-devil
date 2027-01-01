//! What the sidebar learns of a camera by asking it: a snapshot for a hover card, and whether the login saved with a
//! stream gets in. Both are the user's to start (a hover, a start or a rescan), answered from the last answer within a
//! cooldown so a pointer or a poll cannot hammer a camera, and go to hosts the routes have already seen a viewer open for.

use crate::{network::row, throttled::Throttled};
use api_types::live::{LiveItemRef, NetworkRow};
use bytes::Bytes;
use camera::{Camera, Device, Head, Login, Web};
use playback::SharedFrame;
use std::{
    hash::{BuildHasher, Hash, RandomState},
    net::Ipv4Addr,
    sync::Arc,
    time::Duration,
};
use tokio::sync::Semaphore;
use workspace::LiveVideoContent;

/// How long a camera may take to answer a snapshot: hovering must not leave a request hanging.
pub const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(3);
/// How long an answer, or a failure, is kept before the camera is asked again.
const COOLDOWN: Duration = Duration::from_secs(10);

/// The longest side of a hover picture, in pixels.
const PICTURE_EDGE: u32 = 560;

/// How many pictures are encoded at once. A frame asked for while all are busy has no picture; the next hover refresh
/// asks again, with a newer frame.
const ENCODING: usize = 2;

/// The JPEG of `frame` shrunk to the hover card's size; `None` when it cannot be encoded.
fn encode(frame: &SharedFrame) -> Option<Bytes> {
    match media::frame_jpeg(frame, PICTURE_EDGE) {
        Ok(jpeg) => Some(Bytes::from(jpeg.bytes)),
        Err(error) => {
            tracing::debug!("No picture: {error}");
            None
        }
    }
}

/// The snapshots and login checks the app has asked for, by key, and the pictures of open streams.
pub struct Glances {
    keys: RandomState,
    snapshots: Throttled<Bytes>,
    checks: Throttled<NetworkRow>,
    /// Admission to the encoder: a permit lasts as long as the encode, even when the one who asked has left.
    encoding: Arc<Semaphore>,
}

impl Default for Glances {
    fn default() -> Self {
        Self {
            keys: RandomState::new(),
            snapshots: Throttled::new(COOLDOWN),
            checks: Throttled::new(COOLDOWN),
            encoding: Arc::new(Semaphore::new(ENCODING)),
        }
    }
}

impl Glances {
    /// An edit keeps the item id but can change the endpoint or login. Hash them with a per-cache seed so
    /// the cooldown identifies the actual read without storing credentials.
    fn key(&self, target: impl Hash, web: Web, login: Option<&Login>) -> String {
        let login = login.map(|login| (login.user.as_str(), login.password.expose()));
        let hash = self
            .keys
            .hash_one((target, web.scheme.as_str(), web.port, login));
        format!("{hash:016x}")
    }

    /// The picture of a stream for a hover card, whichever sidebar view asks: the newest one an open viewer has on screen
    /// (none until its first), else a snapshot of the stream's camera with the stream's own login. `open` is whether the
    /// stream's viewer was requested. `None` when the host is not started or the camera does not give one. A camera is asked
    /// at most once per 10 s for a login and head.
    pub async fn stream_picture(
        &self,
        live: &crate::LiveSources,
        content: &LiveVideoContent,
        open: bool,
    ) -> Option<Bytes> {
        if let Some(shown) = live.open_picture(content) {
            return self.picture(&shown?).await;
        }
        let resolved = &content.camera;
        let (Some(head), Ok(camera)) = (
            Head::new(resolved.head),
            crate::camera_of(resolved, SNAPSHOT_TIMEOUT),
        ) else {
            return None;
        };
        if !(open || live.has_started(&resolved.host)) {
            return None;
        }
        let snapshot = self.snapshot(camera, head).await;
        // Another window may have opened this shared feed while the snapshot was in flight.
        if let Some(shown) = live.open_picture(content) {
            return self.picture(&shown?).await;
        }
        snapshot
    }

    /// The JPEG of a picture an open viewer holds, for the hover card. A frame is encoded once, however many ask while
    /// it is the newest; the work is on the blocking pool and at most `ENCODING` at a time. `None` when it cannot be
    /// encoded, or the encoder is busy: busy is not remembered, so a frame that stays the newest (a paused stream) is
    /// encoded when asked for again.
    pub async fn picture(&self, frame: &SharedFrame) -> Option<Bytes> {
        let (permits, shared) = (Arc::clone(&self.encoding), frame.clone());
        frame
            .preview(async move {
                let permit = permits.try_acquire_owned().ok()?;
                tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    encode(&shared)
                })
                .await
                .ok()
            })
            .await
    }

    /// Takes every encoding permit until the result is dropped, so a test can make the encoder busy.
    #[cfg(test)]
    pub(crate) fn hold_encoders(&self) -> tokio::sync::OwnedSemaphorePermit {
        let all = u32::try_from(ENCODING).expect("a small count");
        Arc::clone(&self.encoding)
            .try_acquire_many_owned(all)
            .expect("the encoder is idle")
    }

    /// The JPEG of `head` of `camera` (which carries its login and its timeout). Streams of one camera, login and head
    /// share one read and one cooldown. `None` when the camera does not give one.
    pub async fn snapshot(&self, camera: Camera, head: Head) -> Option<Bytes> {
        let key = self.key(
            (camera.host.as_str(), head.number()),
            camera.web,
            camera.login.as_ref(),
        );
        self.snapshots
            .get(&key, move || async move {
                let device = Device::new(&camera).ok()?;
                match device.snapshot(head).await {
                    Ok(jpeg) => Some(jpeg),
                    Err(error) => {
                        tracing::debug!("No snapshot: {error}");
                        None
                    }
                }
            })
            .await
    }

    /// What signing in to `item`'s camera at `addr` on `web` with `login` finds; `None` when no Axis
    /// camera answered. Nothing is sent to a host that does not answer as a camera.
    pub async fn check(
        &self,
        item: &LiveItemRef,
        addr: Ipv4Addr,
        web: Web,
        login: Login,
    ) -> Option<NetworkRow> {
        let key = self.key((&item.session, item.item, addr), web, Some(&login));
        self.checks
            .get(&key, move || async move {
                camera::check(addr, web, login)
                    .await
                    .map(|found| row(&found))
            })
            .await
    }
}

#[cfg(test)]
mod tests;
