//! DataHub plugin overlays on a shared feed. The tracks belong to its Owners, independently of the
//! camera and built-in overlays that the last Guest can keep watching.

use super::{Overlay, Run, Shared, Spec, built_in};
use foundation::UserError;
use handlers::Handlers;
use scene_store::LiveTrack;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::{
    sync::{Mutex, watch},
    task::JoinHandle,
};

pub(super) struct PluginExtras {
    /// Changed under the source registry's lock, together with the total viewer count.
    owners: AtomicUsize,
    /// Empty while there are no Owners, `None` on shutdown. Dropping the tracks cancels their decoders.
    active: watch::Sender<Option<Vec<Overlay>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl PluginExtras {
    pub(super) fn new(shared: Arc<Shared>) -> Self {
        let (active, changes) = watch::channel(Some(Vec::new()));
        Self {
            owners: AtomicUsize::new(0),
            active,
            worker: Mutex::new(Some(tokio::spawn(serve(shared, changes)))),
        }
    }

    pub(super) fn acquire(
        &self,
        spec: &Spec,
        handlers: &Handlers,
        shared: &Shared,
    ) -> Result<(), UserError> {
        if self.owners.load(Ordering::Acquire) == 0 {
            let tracks = spec
                .extra_overlays
                .iter()
                .filter(|extra| !built_in(extra))
                .map(|extra| Overlay::start(extra, handlers, None, &shared.snapshot_rev))
                .collect::<Result<Vec<_>, _>>()?;
            self.active.send_replace(Some(tracks));
        }
        self.owners.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    pub(super) fn release(&self) {
        if self.owners.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.active.send_modify(|tracks| {
                if let Some(tracks) = tracks {
                    tracks.clear();
                }
            });
        }
    }

    pub(super) fn retry(&self) {
        self.active
            .send_if_modified(|tracks| tracks.as_ref().is_some_and(|tracks| !tracks.is_empty()));
    }

    /// Release the watch lock before looking in a track's image cache. Owner departures need the writer.
    pub(super) fn tracks(&self) -> Vec<Arc<LiveTrack>> {
        self.active
            .borrow()
            .iter()
            .flatten()
            .map(|overlay| Arc::clone(&overlay.track))
            .collect()
    }

    pub(super) async fn close(&self) {
        self.active.send_replace(None);
        let mut worker = self.worker.lock().await;
        if let Some(task) = worker.as_mut() {
            let _ = task.await;
            *worker = None;
        }
    }
}

/// One worker serializes transport changes. While the previous connections close, only the latest demand
/// is retained. The transport tasks hold session senders, never a reference keeping the decoder alive.
async fn serve(shared: Arc<Shared>, mut changes: watch::Receiver<Option<Vec<Overlay>>>) {
    loop {
        let mut run = Run::new(0);
        {
            let tracks = changes.borrow_and_update();
            let Some(tracks) = tracks.as_ref() else {
                return;
            };
            run.subscribe(&shared, None, tracks, None);
        }
        let closed = changes.changed().await.is_err();
        run.end().await;
        shared.board.plugin_extra_failed(false, shared.clock.now());
        if closed {
            return;
        }
    }
}
