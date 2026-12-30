//! A viewer's wish to have the next entry readied: kept for as long as the stream lives and acted on while the
//! `playback.prepare_next_video` setting is on.

use crate::prepare::{Preparation, Preparer, Work};
use scene_store::Admission;
use settings::{Settings, State};
use std::sync::Arc;
use tokio::sync::watch;
use workspace::Content;

const SETTING: &str = "playback.prepare_next_video";

/// What the stream's viewer asked to have prepared and what runs for it. The entry is looked up in the Content the
/// stream's lease holds, so a viewer can only have the files of its own Content read. Ends the preparation with it.
pub(super) struct Preparing<'a> {
    content: &'a Content,
    preparer: &'a Preparer,
    admission: Admission,
    /// The settings, which the stream hears change instead of asking again and again.
    changes: watch::Receiver<Arc<State>>,
    wanted: Option<Work>,
    running: Option<(Work, Preparation)>,
}

impl<'a> Preparing<'a> {
    pub(super) fn new(
        content: &'a Content,
        preparer: &'a Preparer,
        settings: &Settings,
        admission: Admission,
    ) -> Self {
        Self {
            content,
            preparer,
            admission,
            changes: settings.subscribe(),
            wanted: None,
            running: None,
        }
    }

    /// Takes the viewer's latest wish: the entry `entry` names and the lanes labelled `lanes`. No entry, or one the
    /// Content does not have, wishes for nothing.
    pub(super) fn ask(&mut self, entry: Option<&str>, lanes: &[String]) {
        self.wanted = entry
            .and_then(|id| {
                self.content
                    .entries()
                    .iter()
                    .find(|entry| entry.id.as_str() == id)
            })
            .map(|entry| Work::of(entry, lanes, self.admission));
        self.follow();
    }

    /// Resolves when the settings changed since they were last looked at; never resolves once they can no longer
    /// change.
    pub(super) async fn settings_changed(&mut self) {
        if self.changes.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }

    /// Makes what runs what is wanted while the setting is on, and nothing otherwise.
    pub(super) fn follow(&mut self) {
        let on = self
            .changes
            .borrow_and_update()
            .stored(SETTING)
            .and_then(serde_json::Value::as_bool)
            == Some(true);
        match self.wanted.as_ref().filter(|_| on) {
            Some(work)
                if self
                    .running
                    .as_ref()
                    .is_some_and(|(running, _)| running == work) => {}
            Some(work) => {
                self.running = Some((work.clone(), self.preparer.start(work.clone())));
            }
            None => self.running = None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video_sources::VideoSources;
    use foundation::{CancelToken, HostPath, ItemId};
    use handler_api::Decoder;
    use live::fake::{Hold, TestDecoder};
    use overlays::OverlayService;
    use playback::{CachePool, Registry};
    use scene_store::TrackRegistry;
    use std::path::Path;
    use workspace::{OverlayRecipe, VideoRecipe};

    #[tokio::test]
    async fn deferred_requests_keep_the_admission_of_the_seat_that_asked() {
        let folder = tempfile::tempdir().unwrap();
        let cache = folder.path();
        let file = cache.join("times.txt");
        std::fs::write(&file, "1000\n").unwrap();
        let hold = Arc::new(Hold::default());
        let decoder = TestDecoder(Arc::clone(&hold));
        let recipe = VideoRecipe {
            video: HostPath::new(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/video/cfr_h264_gop10_bf2.mp4"),
            ),
            overlays: vec![OverlayRecipe {
                label: "times".into(),
                slot: "timestamps".into(),
                path: HostPath::new(&file),
                handler: decoder.spec().id.clone(),
                options: Default::default(),
            }],
        };
        let handlers = handlers::Handlers::built_in().with_decoders([Arc::new(decoder) as _]);
        let content = recipe
            .content(&ItemId::generate(), &handlers, &CancelToken::new())
            .unwrap();
        let overlays =
            OverlayService::new(TrackRegistry::new(handlers.decoder_lookup(), Some(cache)));
        let videos = VideoSources::new(Registry::new(CachePool::new(64 << 20)), cache);
        let (_stop, stopping) = watch::channel(false);
        let preparer = Preparer::new(Arc::new(videos), Arc::new(overlays), stopping);
        let settings = Settings::load(&cache.join("settings.json")).unwrap();
        let mut owner = Preparing::new(&content, &preparer, &settings, Admission::Compute);
        let mut guest = Preparing::new(&content, &preparer, &settings, Admission::Reuse);
        let entry = Some(content.entries()[0].id.as_str());
        let lanes = ["times".into()];
        owner.ask(entry, &lanes);
        preparer.wait_until_idle();
        guest.ask(entry, &lanes);
        preparer.wait_until_idle();
        assert!(!cache.join(media::INDEX_FOLDER).exists());
        assert_eq!(hold.runs(), 0);

        settings.update(SETTING, |_| Some(true.into())).unwrap();
        guest.follow();
        preparer.wait_until_idle();
        assert!(
            cache.join(media::INDEX_FOLDER).exists(),
            "the Guest may index the video"
        );
        assert_eq!(hold.runs(), 0, "the Guest cannot start the plugin");

        owner.follow();
        preparer.wait_until_idle();
        assert_eq!(
            hold.runs(),
            1,
            "the Owner's earlier request is still in effect"
        );
    }
}
