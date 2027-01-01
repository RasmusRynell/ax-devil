//! What a playback session knows of its viewer and of the entry it opened.

use super::{catalogs::CatalogFeed, lanes, wire::Wire};
use crate::{
    exports::ExportService, gop_cache::GopCache, prepare::Preparer, video_sources::VideoSources,
};
use api_types::{
    Audience,
    playback::{CadenceWire, PLAYBACK_PROTOCOL, ServerMessage, VideoPtsWire},
};
use catalogs::Library;
use foundation::{FrameRate, FrameSize, Timeline};
use media::{Cadence, PtsTiming};
use overlays::OverlayService;
use scene::matching::MatchPolicy;
use sessions::SessionId;
use settings::Settings;
use std::{collections::BTreeMap, sync::Arc};
use workspace::{Content, Entry};

/// What the stream knows of the viewer and of the entry it opened.
pub(super) struct Setup<'a> {
    /// The entry: its video, which the session plays, and its overlays, one lane each.
    pub(super) entry: &'a Entry,
    /// How the workspace says each lane matches its records to frames; `None` is the default.
    pub(super) matching: &'a BTreeMap<String, MatchPolicy>,
    /// The frame the viewer opened on.
    pub(super) start_frame: Option<u64>,
    /// The most bytes of Sample Items the viewer holds at once.
    pub(super) data_bytes: u64,
    /// What the viewer may learn from an error, a warning or a lane problem.
    pub(super) audience: Audience,
    /// Whether the lanes may build what is missing.
    pub(super) admission: scene_store::Admission,
    /// The Session the viewer is in, which scopes the user catalogs a Guest is shown.
    pub(super) session: SessionId,
    /// The size of the decoded pictures.
    pub(super) size: FrameSize,
    /// The form the viewer is sent frames in.
    pub(super) wire: Wire,
    /// Shared compressed GOP cache when this remote viewer negotiated WebCodecs streaming.
    pub(super) gop_cache: Option<Arc<GopCache>>,
    /// The video's warnings, which name the host's files.
    pub(super) warnings: Vec<String>,
    /// How the video's frame times come from its timestamps; `None` for an image sequence.
    pub(super) pts: Option<PtsTiming>,
    /// How evenly the video's frames are spaced; `None` for a one-frame video.
    pub(super) cadence: Option<Cadence>,
    /// The rate the video's stream declares; `None` when it declares none.
    pub(super) frame_rate: Option<FrameRate>,
    /// Codec of the original stream, including when playback uses decoded frames.
    pub(super) source_codec: Option<&'static str>,
    /// The catalogs a lane may draw with, which the viewer asks for by id.
    pub(super) library: &'a Library,
    /// Opens the lanes' overlays.
    pub(super) overlays: &'a OverlayService,
    /// Runs the viewer's export.
    pub(super) exports: &'a Arc<ExportService>,
    /// The open videos, which an export reads from.
    pub(super) videos: &'a Arc<VideoSources>,
    /// The Content the entry belongs to, whose other entries the viewer may ask to have prepared.
    pub(super) content: &'a Content,
    /// Readies the entry the viewer asks for.
    pub(super) preparer: &'a Preparer,
    /// Says whether it is allowed.
    pub(super) settings: &'a Settings,
}

impl Setup<'_> {
    /// Builds the `ServerMessage::Opened` payload describing this entry and its negotiated transport.
    pub(super) fn opened_message(
        &self,
        timeline: &Timeline,
        raw_frame_bytes: u64,
        lanes: &lanes::Lanes,
        catalogs: &CatalogFeed,
    ) -> ServerMessage {
        // The same window must fit both native WebCodecs frames and a switch to JPEG during playback.
        let mut frame_bytes = self.wire.frame_bytes(self.size, raw_frame_bytes);
        if let Some(cache) = &self.gop_cache {
            let info = cache.info();
            let native = u64::from(info.coded_width)
                .saturating_mul(u64::from(info.coded_height))
                .saturating_mul(4);
            frame_bytes = frame_bytes.max(native);
        }
        ServerMessage::Opened {
            protocol: PLAYBACK_PROTOCOL,
            frame_count: timeline.len(),
            duration_us: timeline.duration().as_us(),
            frame_bytes,
            width: self.size.width,
            height: self.size.height,
            source_codec: self
                .source_codec
                .filter(|_| self.audience.host_details)
                .map(str::to_owned),
            fps: self
                .frame_rate
                .map(|rate| f64::from(rate.num()) / f64::from(rate.den())),
            warnings: if self.audience.host_details {
                self.warnings.clone()
            } else {
                Vec::new()
            },
            lanes: lanes.infos(self.entry, self.matching),
            lane_defaults: lanes::lane_defaults(self.library),
            catalogs: catalogs.listing(),
            video_pts: self.pts.map(|pts| VideoPtsWire {
                time_base: [pts.time_base.0, pts.time_base.1],
                first_pts: pts.first_pts,
            }),
            cadence: self.cadence.as_ref().map(|cadence| CadenceWire {
                variable: cadence.variable,
                periods_us: cadence.periods_us.clone(),
            }),
            encoded: self
                .gop_cache
                .as_ref()
                .map(|cache| Box::new(cache.wire_info())),
        }
    }
}
