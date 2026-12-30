//! Held worker and socket delivery regressions for a capability's lifetime.
use super::*;
use api_types::inspect::InspectionRelease;
use foundation::UserError;
use handler_api::Form;
use scene::MatchBasis;
use scene::{Coverage, Fields, FilterPolicy};
use scene_store::{History, HistoryUnavailable};
use std::sync::{Weak, atomic::Ordering};

pub(super) struct HeldRead {
    inner: Arc<dyn TrackRead>,
    pub(super) started: tokio::sync::Notify,
    release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    reads: std::sync::atomic::AtomicUsize,
}
impl HeldRead {
    pub(super) fn new(
        inner: Arc<dyn TrackRead>,
        release: Option<std::sync::mpsc::Receiver<()>>,
    ) -> Self {
        Self {
            inner,
            started: Default::default(),
            release: Mutex::new(release),
            reads: Default::default(),
        }
    }
}
impl TrackRead for HeldRead {
    fn bases(&self) -> &[MatchBasis] {
        self.inner.bases()
    }
    fn default_basis(&self) -> MatchBasis {
        self.inner.default_basis()
    }
    fn options(&self) -> &Form {
        self.inner.options()
    }
    fn snapshot(&self) -> Arc<TrackSnapshot> {
        self.inner.snapshot()
    }
    fn on_change(&self, listener: Weak<dyn Fn() + Send + Sync>) {
        self.inner.on_change(listener);
    }
    fn history(&self) -> Result<Arc<History>, HistoryUnavailable> {
        self.inner.history()
    }
    fn coverage(&self) -> Coverage {
        self.inner.coverage()
    }
    fn filter(&self) -> &FilterPolicy {
        self.inner.filter()
    }
    fn metadata(&self) -> &Fields {
        self.inner.metadata()
    }
    fn scene_in(&self, snapshot: &TrackSnapshot, index: usize) -> Result<Arc<Scene>, UserError> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        if let Some(release) = self.release.lock().unwrap().take() {
            self.started.notify_one();
            release
                .recv_timeout(Duration::from_secs(20))
                .expect("held Scene read released in time");
        }
        self.inner.scene_in(snapshot, index)
    }
    fn item_in(&self, snapshot: &TrackSnapshot, index: usize) -> Result<Arc<[u8]>, UserError> {
        self.inner.item_in(snapshot, index)
    }
}

#[test]
fn released_work_neither_starts_nor_delivers_and_a_fresh_inspection_works() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(bounded("whole released-inspection sequence", async {
        let (_folder, viewer, revision) = super::pins::pin_viewer().await;
        let (input, snapshot, frame) = viewer.inspect_target(0, revision, 10).unwrap();
        let (_authority, receiver) = watch::channel(Authority::default());
        let gate = Gate::new(receiver, || 0);
        gate.open(timeline());
        let mut owner = Inspections::default();
        // The first read is already decoding when its capability is replaced. Its echoed generation must not
        // deliver an Unavailable reply either: the same validity handle owns initial and continuation results.
        let (release, waiting) = std::sync::mpsc::channel();
        let release = ReleaseOnDrop(release);
        let track = Arc::new(HeldRead::new(input.clone(), Some(waiting)));
        owner.ask_target(
            101,
            0,
            revision,
            10,
            "cvat_track_7".into(),
            Some((track.clone(), snapshot.clone(), frame)),
        );
        bounded("initial read started", track.started.notified()).await;
        owner.ask(&viewer, 102, 0, revision, 10, "missing".into());
        owner.ask(&viewer, 103, 0, revision, 10, "cvat_track_7".into());
        drop(release);
        let old = bounded("superseded initial result", owner.next()).await;
        let fresh = bounded("replacement initial result", owner.next()).await;
        let delivered = deliver(gate.clone(), vec![old, fresh]).await;
        let [
            ServerMessage::Inspected {
                request: 103,
                inspection:
                    InspectionWire::Found {
                        continuation: Some(cursor),
                        fields,
                        ..
                    },
                ..
            },
        ] = delivered.as_slice()
        else {
            panic!("only the newest request should reach the socket");
        };
        let ordinal = fields.iter().find_map(|field| field.cut).unwrap()[0] as u32;

        // Both replies have finished, but the client releases the token before the writer sends them.
        let read = |request, field| InspectionRead {
            request,
            token: cursor.token.clone(),
            field,
            raw: None,
            pins: None,
            path: false,
            offset: 0,
        };
        let resolve = |s, r, n| viewer.inspect_target(s, r, u64::from(n));
        let mut pending = Vec::new();
        for (request, field) in [(201, None), (202, Some(ordinal))] {
            owner.continue_read(read(request, field), resolve);
            let outgoing = bounded("completed continuation", owner.next()).await;
            let ServerMessage::InspectContinued { result, .. } = decode(&outgoing.message) else {
                panic!("continuation reply");
            };
            assert!(matches!(
                (field, result),
                (None, InspectionReadResult::Page { .. })
                    | (Some(_), InspectionReadResult::Chunk { .. })
            ));
            pending.push(outgoing);
        }
        // One more read is in flight. Its pending successor must give up its input immediately on release.
        owner.continue_read(read(203, None), resolve);
        let queued = Arc::new(HeldRead::new(input.clone(), None));
        let held = Arc::downgrade(&queued);
        owner.continue_read(read(204, Some(ordinal)), |_, _, _| {
            Some((queued, snapshot.clone(), frame))
        });
        assert!(held.upgrade().is_some());
        owner.release_read(&InspectionRelease::Token {
            token: cursor.token.clone(),
        });
        assert!(held.upgrade().is_none(), "released work retained its input");
        pending.push(bounded("cancelled continuation", owner.next()).await);
        assert!(deliver(gate.clone(), pending).await.is_empty());
        owner.ask(&viewer, 205, 0, revision, 10, "cvat_track_7".into());
        let fresh = bounded("fresh inspection after release", owner.next()).await;
        assert!(matches!(
            deliver(gate.clone(), vec![fresh]).await.as_slice(),
            [ServerMessage::Inspected {
                request: 205,
                inspection: InspectionWire::Found { .. },
                ..
            }]
        ));

        // Admission can precede actual blocking-pool execution. Cancel while the sole worker is occupied:
        // the already-submitted first job must check validity before any Scene decode when it finally starts.
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, waiting) = std::sync::mpsc::channel();
        let release = ReleaseOnDrop(release);
        let occupied = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            waiting
                .recv_timeout(Duration::from_secs(20))
                .expect("occupied worker released");
        });
        bounded("blocking pool occupied", ready).await.unwrap();
        let track = Arc::new(HeldRead::new(input, None));
        owner.ask_target(
            301,
            0,
            revision,
            10,
            "cvat_track_7".into(),
            Some((track.clone(), snapshot, frame)),
        );
        owner.release_read(&InspectionRelease::Request { request: 301 });
        drop(release);
        bounded("occupied worker finished", occupied).await.unwrap();
        let outgoing = bounded("cancelled-before-start job finishes", owner.next()).await;
        assert_eq!(
            track.reads.load(Ordering::SeqCst),
            0,
            "cancelled work must not start a Scene decode"
        );
        assert!(deliver(gate, vec![outgoing]).await.is_empty());
    }));
}

pub(super) async fn deliver(gate: Gate, outgoing: Vec<Outgoing>) -> Vec<ServerMessage> {
    use futures_util::sink;
    let delivered = Arc::new(Mutex::new(Vec::new()));
    let socket = Box::pin(sink::unfold(
        delivered.clone(),
        |delivered, message| async move {
            delivered.lock().unwrap().push(message);
            Ok::<_, ()>(delivered)
        },
    ));
    let (outbox, writer) = crate::routes::playback::spawn_writer(socket, gate);
    for message in outgoing {
        bounded("inspection delivery queued", outbox.send(message))
            .await
            .unwrap();
    }
    drop(outbox);
    bounded("inspection writer finished", writer).await.unwrap();
    delivered.lock().unwrap().iter().map(decode).collect()
}
