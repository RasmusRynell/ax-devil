//! View state: what a window shows of the Doc, and the rules that keep it inside the Doc.
//!
//! The presenter's [`View`] is what the Owner seats published; an exploring seat has its own. Both are cut down to
//! what the Doc has open by [`restrict`] after every Doc change.

use super::{
    layout::{Layout, Leaf, ViewerId},
    state::Doc,
};
use playback::ClockIntent;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::Duration};
use tokio::time::Instant;
use ts_rs::TS;
use workspace::store::{Resolution, WorkspaceState};
use workspace::{Content, ContentId, Entry, ItemId};

/// What the sidebar shows; part of the view a session shares.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SidebarView {
    /// The whole Workspace.
    #[default]
    Workspace,
    /// The Owner's saved launches.
    Favorites,
    /// Live streams.
    Live,
    /// Offline videos.
    Offline,
    /// Bookmarks.
    Bookmarks,
    /// Plugins.
    Plugins,
    /// The session this client is in, and the sessions it can watch.
    Sessions,
    /// A plugin's view, named `<plugin id>.<view id>`. A Guest has them only while sharing allows plugin views.
    Plugin {
        /// The view's qualified id.
        view: String,
    },
}

/// What the sidebar shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Sidebar {
    /// Which view.
    pub view: SidebarView,
    /// Whether the sidebar is open.
    pub open: bool,
}

impl Default for Sidebar {
    fn default() -> Self {
        Self {
            view: SidebarView::default(),
            open: true,
        }
    }
}

/// The part of a video a window shows: a rectangle in video coordinates, each of `x`, `y`, `w` and `h` a fraction of
/// the frame. A window fits it inside its own video area, so one of another shape shows at least this region.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, TS)]
pub struct Viewport {
    /// Left edge.
    pub x: f64,
    /// Top edge.
    pub y: f64,
    /// Width.
    pub w: f64,
    /// Height.
    pub h: f64,
}

// The fields are finite: JSON has no NaN, and `settled` clamps.
impl Eq for Viewport {}

/// The least a viewport spans of an axis: a tenth is the most zoom a window has.
const MIN_SPAN: f64 = 0.05;

impl Viewport {
    /// This rectangle cut down to the frame, or `None` when it shows the whole frame, which is how the whole frame is
    /// always written.
    pub fn settled(self) -> Option<Self> {
        let span = |length: f64| length.clamp(MIN_SPAN, 1.0);
        let (w, h) = (span(self.w), span(self.h));
        let (x, y) = (self.x.clamp(0.0, 1.0 - w), self.y.clamp(0.0, 1.0 - h));
        (w < 1.0 || h < 1.0).then_some(Self { x, y, w, h })
    }
}

/// The two overlays a window can turn off: object details (hover, chip and selection) and lane names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Overlays {
    /// Whether hovering or clicking an object shows its details.
    pub object_details: bool,
    /// Whether a lane's chip shows its name.
    pub lane_names: bool,
}

impl Default for Overlays {
    fn default() -> Self {
        Self {
            object_details: true,
            lane_names: true,
        }
    }
}

/// One of the [`Overlays`] toggles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Overlay {
    /// Hover, chip and selection of objects.
    ObjectDetails,
    /// The name on a lane's chip.
    LaneNames,
}

impl Overlays {
    /// These toggles with `overlay` set to `shown`.
    pub fn with(self, overlay: Overlay, shown: bool) -> Self {
        match overlay {
            Overlay::ObjectDetails => Self {
                object_details: shown,
                ..self
            },
            Overlay::LaneNames => Self {
                lane_names: shown,
                ..self
            },
        }
    }
}

/// What one open viewer shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ViewerView {
    /// The item the viewer shows. Another viewer may show the same one.
    #[ts(as = "String")]
    pub item: ItemId,
    /// Whether opening other content leaves this viewer where it is.
    #[serde(default)]
    pub pinned: bool,
    /// What this window's clock for the viewer is doing; absent until it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub clock: Option<ClockIntent>,
    /// The entry of the item's Content the viewer shows. The backend keeps it naming an entry of the Content as it is
    /// resolved now; absent while the item is not resolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<String>")]
    pub entry: Option<ContentId>,
    /// The part of the video the viewer shows; absent shows the whole frame. Only a viewport change sets it: a view
    /// sent whole keeps the one stored, so a stale copy never reverts another seat's zoom.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub viewport: Option<Viewport>,
}

/// What a window shows of the Doc. Items the Doc does not have open are dropped by the backend, with their viewers.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct View {
    /// The sidebar.
    pub sidebar: Sidebar,
    /// The viewer in front; absent shows the welcome page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<u32>")]
    pub active: Option<ViewerId>,
    /// What each open viewer shows. A viewer the layout does not place is dropped by the backend.
    #[ts(as = "BTreeMap<u32, ViewerView>")]
    pub viewers: BTreeMap<ViewerId, ViewerView>,
    /// Temporary lane slots by playlist id, shared by viewers of that playlist in this view only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kept_lanes: Option<BTreeMap<String, Vec<String>>>,
    /// Where the viewers are; absent while there are none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub layout: Option<Layout>,
    /// The overlays every viewer of the view draws. Only an overlay command sets them: a view sent whole keeps the
    /// ones stored, so a stale copy never reverts another seat's toggle.
    #[serde(default)]
    pub overlays: Overlays,
}

impl View {
    /// Guests see the Workspace instead of Favorites or a disallowed plugin sidebar.
    pub fn for_guest(mut self, plugin_views: bool) -> Self {
        if self.sidebar.view == SidebarView::Favorites
            || (!plugin_views && matches!(self.sidebar.view, SidebarView::Plugin { .. }))
        {
            self.sidebar.view = SidebarView::Workspace;
        }
        if !plugin_views {
            self.layout = self
                .layout
                .and_then(|layout| layout.retain(&|leaf| matches!(leaf, Leaf::Viewer(_))));
        }
        self
    }
}

/// `view` cut down to what `doc` has open: no viewer, and no pane, for an item that is not open, and no viewer outside
/// the layout. A resolved item that lost the selected entry also loses that viewer. A pane that loses its viewer
/// gives its space to its sibling. Each viewer's entry is made one of its
/// item's Content, as [`shown_entry`] picks it: this is the one place that decides which entry a viewer shows.
pub fn restrict(view: &View, doc: &Doc) -> View {
    // Destructured without `..`, so a new field does not compile until its restriction is decided.
    let View {
        sidebar,
        active,
        viewers,
        kept_lanes,
        layout,
        overlays,
    } = view;
    let Doc { workspace } = doc;
    let open = &workspace.open;
    let layout = layout.clone().and_then(|layout| {
        layout.retain(&|leaf| match leaf {
            // A plugin pane does not depend on the Doc.
            Leaf::Plugin(_) => true,
            Leaf::Viewer(id) => viewers.get(&id).is_some_and(|viewer| {
                open.contains(&viewer.item)
                    && match (&viewer.entry, workspace.resolutions.get(&viewer.item)) {
                        (Some(entry), Some(Resolution::Resolved { content, .. })) => {
                            content.entry(entry).is_some()
                        }
                        _ => true,
                    }
            }),
        })
    });
    let viewers: BTreeMap<_, _> = layout
        .iter()
        .flat_map(Layout::viewers)
        .filter_map(|id| Some((id, viewers.get(&id)?)))
        .map(|(id, viewer)| {
            // Destructured too: a new field of a viewer's view must decide here whether the Doc restricts it.
            let ViewerView {
                item,
                pinned,
                clock,
                entry,
                viewport,
            } = viewer;
            // While the item resolves again the entry asked for is kept: whether it is gone is for the new Content
            // to say, so a reload does not send the viewer back to the first entry.
            let entry = match workspace.resolutions.get(item) {
                Some(Resolution::Pending { .. }) => entry.clone(),
                _ => shown_entry(workspace, item, entry.as_ref()).map(|shown| shown.id.clone()),
            };
            (
                id,
                ViewerView {
                    item: *item,
                    pinned: *pinned,
                    clock: *clock,
                    entry,
                    viewport: *viewport,
                },
            )
        })
        .collect();
    let kept_lanes = kept_lanes.as_ref().and_then(|choices| {
        let mut kept = BTreeMap::new();
        for item in open {
            if let Some(Resolution::Resolved {
                content: Content::Playlist(list),
                ..
            }) = workspace.resolutions.get(item)
            {
                for span in &list.playlists {
                    let id = span.id.to_string();
                    if let Some(slots) = choices.get(&id).filter(|slots| !slots.is_empty()) {
                        kept.insert(id, slots.clone());
                    }
                }
            }
        }
        (!kept.is_empty()).then_some(kept)
    });
    View {
        // Nothing about the sidebar depends on the Doc.
        sidebar: sidebar.clone(),
        active: active.filter(|id| viewers.contains_key(id)),
        viewers,
        kept_lanes,
        layout,
        overlays: *overlays,
    }
}

/// The entry a viewer of `item` shows when it asks for `requested`: that entry while the item's Content has it, else
/// its first entry the user has not hidden, else its first. `None` while the item is not resolved.
pub(super) fn shown_entry<'a>(
    workspace: &'a WorkspaceState,
    item: &ItemId,
    requested: Option<&ContentId>,
) -> Option<&'a Entry> {
    let content: &Content = match workspace.resolutions.get(item)? {
        Resolution::Resolved { content, .. } => content,
        Resolution::Pending { .. } | Resolution::Failed(_) => return None,
    };
    let entries = content.entries();
    requested
        .and_then(|id| content.entry(id))
        .or_else(|| entries.iter().find(|entry| !workspace.entry_hidden(entry)))
        .or_else(|| entries.first())
}

/// The most View changes a seat has applied per second.
const VIEWS_PER_SECOND: u32 = 60;

/// The View lane of one seat: it keeps the latest view offered and releases it at most [`VIEWS_PER_SECOND`] times a
/// second. A view offered while another waits overwrites it, and an overwritten sequence number counts as done
/// because the view that replaced it carries a higher one. The lane never refuses and never closes the socket. A
/// command sent after a waiting view flushes it first, so a command never overtakes a view sent before it.
#[derive(Debug, Default)]
pub struct ViewLane {
    waiting: Option<(u64, View)>,
    last_taken: Option<Instant>,
}

impl ViewLane {
    /// Offers `view` with the client's `seq`. A `seq` not above the waiting one is itself overwritten.
    pub fn offer(&mut self, seq: u64, view: View) {
        if self
            .waiting
            .as_ref()
            .is_none_or(|(waiting, _)| seq > *waiting)
        {
            self.waiting = Some((seq, view));
        }
    }

    /// How long until the waiting view may be taken; `None` when nothing waits, zero when it may be taken now.
    pub fn wait(&self, now: Instant) -> Option<Duration> {
        self.waiting.as_ref()?;
        Some(self.last_taken.map_or(Duration::ZERO, |at| {
            (at + Duration::from_secs(1) / VIEWS_PER_SECOND).saturating_duration_since(now)
        }))
    }

    /// The waiting view if the rate allows applying one at `now`.
    pub fn take(&mut self, now: Instant) -> Option<(u64, View)> {
        if !self.wait(now)?.is_zero() {
            return None;
        }
        self.last_taken = Some(now);
        self.waiting.take()
    }

    /// The waiting view whatever the rate, for a caller that must apply it before something sent after it. The
    /// next [`take`](Self::take) still waits a full period after it.
    pub fn flush(&mut self, now: Instant) -> Option<(u64, View)> {
        self.last_taken = Some(now);
        self.waiting.take()
    }
}

#[cfg(test)]
mod tests;
