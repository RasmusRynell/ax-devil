use crate::item::WorkspaceItem;
use crate::live::LiveVideoContent;
use foundation::{ErrorCode, ItemId, UserError, Warning};
use handler_api::ResolvedPlaylists;
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fmt,
    sync::OnceLock,
};

pub use handler_api::{ImageSequence, LaneSource, OverlayRef, Settings, VideoRef};

/// Names one Content, one playlist of a playlist item, or one entry of a playlist, for as long as its item exists.
/// Derived from the item id and stable resolver keys, so a change of display name or order leaves it intact.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ContentId(String);

// Escape only the separator and the escape character. An arbitrary key, even "%2F", stays one unique segment.
fn segment(key: &str) -> Cow<'_, str> {
    if key.contains(['/', '%']) {
        Cow::Owned(key.replace('%', "%25").replace('/', "%2F"))
    } else {
        Cow::Borrowed(key)
    }
}

impl ContentId {
    /// The id of the Content a single-Content item resolves to.
    pub fn of_item(item: &ItemId) -> Self {
        Self(item.to_string())
    }

    /// The id of the playlist with this resolver key within `item`.
    pub fn of_playlist(item: &ItemId, key: &str) -> Self {
        Self(format!("{item}/{}", segment(key)))
    }

    /// The entry's key is scoped to its playlist even when the item only has one playlist.
    pub fn of_entry(item: &ItemId, playlist: &str, entry: &str) -> Self {
        Self(format!("{item}/{}/{}", segment(playlist), segment(entry)))
    }

    /// This id with the item it names replaced by `item`; the playlist and entry keys stay.
    fn of_other_item(&self, item: &ItemId) -> Self {
        let rest = self.0.find('/').map_or("", |slash| &self.0[slash..]);
        Self(format!("{item}{rest}"))
    }

    /// Whether this id names the item `item` or something inside it: ids are the item's id, then `/` and the keys
    /// inside it.
    pub fn names_item(&self, item: &ItemId) -> bool {
        let own = item.to_string();
        self.0
            .strip_prefix(&own)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    }

    /// The id as text, the form that crosses the wire.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Serialize for ContentId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

/// Only `<item>` or `<item>/<rest>` deserializes, so nothing a client sends can name a Content, playlist or entry no
/// item could have.
impl<'de> Deserialize<'de> for ContentId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        let (item, rest) = match text.split_once('/') {
            Some((item, rest)) => (item, Some(rest)),
            None => (text.as_str(), None),
        };
        let item =
            ItemId::parse(item).ok_or_else(|| de::Error::custom("that is not a content id"))?;
        Ok(match rest {
            Some(rest) if !rest.is_empty() => Self(format!("{item}/{rest}")),
            Some(_) => return Err(de::Error::custom("that is not a content id")),
            None => Self::of_item(&item),
        })
    }
}

impl fmt::Display for ContentId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// One video and the overlays drawn on it: what a viewer opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// Names the entry; viewers open an entry by this id.
    pub id: ContentId,
    /// The name rows and viewers show; unique within a playlist.
    pub label: String,
    /// Where the frames come from.
    pub video: VideoRef,
    /// The overlays, each shown as its own lane; labels and slots are unique within the entry.
    pub overlays: Vec<OverlayRef>,
    /// Whether the entry is hidden until the user shows it.
    pub starts_hidden: bool,
    /// The labels of the lanes that are hidden until the user shows them.
    pub lanes_starting_hidden: Vec<String>,
    /// Facts the resolver states about the entry; the lanes' are on their overlays.
    pub metadata: Settings,
}

impl Entry {
    /// The overlay whose lane has the slot `slot`.
    pub fn lane(&self, slot: &str) -> Option<&OverlayRef> {
        self.overlays.iter().find(|overlay| overlay.slot == slot)
    }

    /// The labels of the lanes that start hidden, as a set to test a long entry's lanes against in constant time.
    pub fn lanes_hidden_at_first(&self) -> HashSet<&str> {
        self.lanes_starting_hidden
            .iter()
            .map(String::as_str)
            .collect()
    }

    /// The lane names: the overlay labels, or the entry's own label for the one plain lane of an entry without
    /// overlays.
    pub fn lane_labels(&self) -> Vec<&str> {
        self.lane_names(|overlay| &overlay.label)
    }

    /// The lane slots: the overlay slots, or the entry's own label for the one plain lane of an entry without
    /// overlays.
    pub fn lane_slots(&self) -> Vec<&str> {
        self.lane_names(|overlay| &overlay.slot)
    }

    fn lane_names(&self, of: impl Fn(&OverlayRef) -> &String) -> Vec<&str> {
        if self.overlays.is_empty() {
            vec![self.label.as_str()]
        } else {
            self.overlays
                .iter()
                .map(|overlay| of(overlay).as_str())
                .collect()
        }
    }
}

/// A recorded video a viewer can seek in, with the overlays added to it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeekableVideoContent {
    /// The item it was resolved from.
    pub item_id: ItemId,
    /// The video and its overlays; its id is the item id.
    pub entry: Entry,
}

/// One playlist of a [`PlaylistContent`]: the next run of its entries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlaylistSpan {
    /// Identifies the playlist within its item.
    pub id: ContentId,
    /// What rows show: the name the resolver gave it, numbered ` (2)`, ` (3)` when another playlist of the item has
    /// the same name.
    pub name: String,
    /// How many entries it holds; the spans cover the entries in order, so the first span starts at entry 0.
    pub entries: usize,
    /// How many matches the resolver found, when it says.
    pub matches: Option<u64>,
    /// How many sequence groups the resolver found, when it says.
    pub sequence_groups: Option<u64>,
    /// Facts the resolver states about the playlist.
    pub metadata: Settings,
}

/// What a playlist of `item` is called: the playlist's own name when the item is unlabelled; else the label, followed
/// by ` / ` and the playlist's name when the item has `several` playlists. Derived each time, never stored.
pub fn playlist_label(item: &WorkspaceItem, span: &PlaylistSpan, several: bool) -> String {
    match (item.label.as_str(), several) {
        ("", _) => span.name.clone(),
        (label, true) => format!("{label} / {}", span.name),
        (label, false) => label.to_owned(),
    }
}

/// Lazily built O(1) entry lookup by `ContentId` for large playlists. Treated as a derived cache for equality and
/// cloning so `PlaylistContent`'s value semantics remain unchanged.
#[derive(Default)]
struct EntryIndex(OnceLock<HashMap<ContentId, usize>>);

impl Clone for EntryIndex {
    fn clone(&self) -> Self {
        Self::default()
    }
}

impl PartialEq for EntryIndex {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl Eq for EntryIndex {}

impl fmt::Debug for EntryIndex {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EntryIndex(..)")
    }
}

/// Several videos in order, each opened as an entry; the playlists of an item split them into runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlaylistContent {
    /// Names this Content.
    pub id: ContentId,
    /// The item it was resolved from.
    pub item_id: ItemId,
    /// The name rows and viewers show: the resolver's.
    pub display_name: String,
    /// The entries of every playlist, in order.
    pub entries: Vec<Entry>,
    /// The playlists, each covering the next run of `entries`; at least one, none empty.
    pub playlists: Vec<PlaylistSpan>,
    /// What the resolver left out of the playlist.
    pub warnings: Vec<Warning>,
    entry_index: EntryIndex,
}

impl PlaylistContent {
    /// What to show for a resolved entry when the playlist is not already its heading.
    pub(crate) fn entry_label(&self, position: usize) -> String {
        let entry = &self.entries[position];
        if self.playlists.len() > 1 {
            let mut end = 0;
            for span in &self.playlists {
                end += span.entries;
                if position < end {
                    return format!("{}/{}", span.name, entry.label);
                }
            }
        }
        entry.label.clone()
    }

    /// This Content as the item `item` resolves to: every id is `item`'s, with the same playlist and entry keys. A
    /// playlist resolved before the item it is for exists takes the id of the item it replaces this way.
    #[must_use]
    pub fn rebound(mut self, item: &ItemId) -> Self {
        self.id = self.id.of_other_item(item);
        self.item_id = *item;
        for entry in &mut self.entries {
            entry.id = entry.id.of_other_item(item);
        }
        for span in &mut self.playlists {
            span.id = span.id.of_other_item(item);
        }
        self.entry_index = EntryIndex::default();
        self
    }

    /// O(1) entry lookup by `id`.
    fn entry(&self, id: &ContentId) -> Option<&Entry> {
        let index = self.entry_index.0.get_or_init(|| {
            self.entries
                .iter()
                .enumerate()
                .map(|(i, entry)| (entry.id.clone(), i))
                .collect()
        });
        if index.len() == self.entries.len() {
            match index.get(id) {
                Some(&at) => {
                    if let Some(entry) = self.entries.get(at)
                        && entry.id == *id
                    {
                        return Some(entry);
                    }
                }
                None => return None,
            }
        }
        self.entries.iter().find(|entry| entry.id == *id)
    }

    /// Builds a [`PlaylistContent`] from its fields.
    pub fn from_parts(
        id: ContentId,
        item_id: ItemId,
        display_name: String,
        entries: Vec<Entry>,
        playlists: Vec<PlaylistSpan>,
        warnings: Vec<Warning>,
    ) -> Self {
        Self {
            id,
            item_id,
            display_name,
            entries,
            playlists,
            warnings,
            entry_index: EntryIndex::default(),
        }
    }
}

/// What a viewer opens, by kind. Viewers register by kind.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Content {
    /// A recorded video.
    SeekableVideo(SeekableVideoContent),
    /// A playlist of recorded videos.
    Playlist(PlaylistContent),
    /// A camera's live stream (boxed: it is much larger than the rest). It has no entries: a viewer opens it from the camera and overlay it names.
    LiveVideo(Box<LiveVideoContent>),
}

impl Content {
    /// Names this Content.
    pub fn id(&self) -> &ContentId {
        match self {
            Content::SeekableVideo(video) => &video.entry.id,
            Content::Playlist(playlist) => &playlist.id,
            Content::LiveVideo(live) => &live.id,
        }
    }

    /// The name rows and viewers show.
    pub fn display_name(&self) -> &str {
        match self {
            Content::SeekableVideo(video) => &video.entry.label,
            Content::Playlist(playlist) => &playlist.display_name,
            Content::LiveVideo(live) => &live.label,
        }
    }

    /// The entries in order: the one entry of a video, or those of a playlist; none for a live video.
    pub fn entries(&self) -> &[Entry] {
        match self {
            Content::SeekableVideo(video) => std::slice::from_ref(&video.entry),
            Content::Playlist(playlist) => &playlist.entries,
            Content::LiveVideo(_) => &[],
        }
    }

    /// The lane slots of every lane a viewer of this Content shows, including a live video's one overlay.
    pub fn lane_slots(&self) -> Vec<&str> {
        match self {
            Content::LiveVideo(live) => vec![live.slot.as_str()],
            _ => self.entries().iter().flat_map(Entry::lane_slots).collect(),
        }
    }

    /// What resolving left out of the Content, such as a skipped sequence.
    pub fn warnings(&self) -> &[Warning] {
        match self {
            Content::SeekableVideo(_) | Content::LiveVideo(_) => &[],
            Content::Playlist(playlist) => &playlist.warnings,
        }
    }

    /// The entry with this id.
    pub fn entry(&self, id: &ContentId) -> Option<&Entry> {
        match self {
            Content::SeekableVideo(video) => (video.entry.id == *id).then_some(&video.entry),
            Content::Playlist(playlist) => playlist.entry(id),
            Content::LiveVideo(_) => None,
        }
    }
}

/// Builds the playlist item's Content. Only display names are numbered. An ambiguous key fails the run so
/// bookmarks and reviewed marks cannot silently follow another entry.
pub(crate) fn playlist_content(
    item: &ItemId,
    resolver: &str,
    resolved: ResolvedPlaylists,
) -> Result<PlaylistContent, UserError> {
    if resolved.playlists.iter().any(|p| p.entries.is_empty()) {
        return Err(UserError::new(
            ErrorCode::PlaylistInvalid,
            "Playlists require at least one entry.",
        )
        .at(*item));
    }
    let names = numbered(resolved.playlists.iter().map(|p| p.name.as_str()));
    let mut ids = HashSet::new();
    let mut entries = Vec::new();
    let mut spans = Vec::with_capacity(names.len());
    let check_key = |key: &str, kind: &str| {
        if key.trim().is_empty() || key.len() > 1024 {
            return Err(UserError::new(
                ErrorCode::PlaylistInvalid,
                format!("The {kind} key must be nonblank and at most 1024 bytes."),
            )
            .at(*item));
        }
        Ok(())
    };
    for (playlist, name) in resolved.playlists.into_iter().zip(names) {
        check_key(&playlist.key, "playlist")?;
        let id = ContentId::of_playlist(item, &playlist.key);
        if !ids.insert(id.clone()) {
            return Err(UserError::new(
                ErrorCode::PlaylistInvalid,
                format!("Duplicate playlist key: {}", playlist.key),
            )
            .at(*item));
        }
        spans.push(PlaylistSpan {
            id,
            name,
            entries: playlist.entries.len(),
            matches: playlist.matches,
            sequence_groups: playlist.sequence_groups,
            metadata: playlist.metadata,
        });
        let entry_names = numbered(playlist.entries.iter().map(|entry| entry.name.as_str()));
        for (entry, entry_name) in playlist.entries.into_iter().zip(entry_names) {
            check_key(&entry.key, "entry")?;
            let id = ContentId::of_entry(item, &playlist.key, &entry.key);
            if !ids.insert(id.clone()) {
                return Err(UserError::new(
                    ErrorCode::PlaylistInvalid,
                    format!(
                        "Duplicate entry key in playlist '{}': {}",
                        playlist.key, entry.key
                    ),
                )
                .at(*item));
            }
            let entry = Entry {
                id,
                label: entry_name,
                video: entry.video,
                overlays: entry.overlays,
                starts_hidden: entry.starts_hidden,
                lanes_starting_hidden: entry.lanes_starting_hidden,
                metadata: entry.metadata,
            };
            check_unique_lanes(item, &entry)?;
            entries.push(entry);
        }
    }
    Ok(PlaylistContent {
        id: ContentId::of_item(item),
        item_id: *item,
        display_name: resolver.to_owned(),
        entries,
        playlists: spans,
        warnings: resolved.warnings,
        entry_index: EntryIndex::default(),
    })
}

/// `names` with the second and later of equal names numbered ` (2)`, ` (3)`, skipping a number when that name is
/// already one of `names`. Names compare as exact strings. A name's numbers are handed out in order from one counter
/// per name, so the work is linear however many playlists share a name.
fn numbered<'a>(names: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let names: Vec<&str> = names.into_iter().collect();
    let present: HashSet<&str> = names.iter().copied().collect();
    // The next number to try for each name seen; two names never produce the same numbered name, so only the
    // names given by the resolver can collide.
    let mut next_number: HashMap<&str, usize> = HashMap::new();
    names
        .iter()
        .map(|&name| {
            let Some(number) = next_number.get_mut(name) else {
                next_number.insert(name, 2);
                return name.to_owned();
            };
            loop {
                let candidate = format!("{name} ({number})");
                *number += 1;
                if !present.contains(candidate.as_str()) {
                    return candidate;
                }
            }
        })
        .collect()
}

/// Fails, naming the label in its reason, when two overlays of `entry` of the item `item` would be the same lane: they
/// share a label or a slot.
pub(crate) fn check_unique_lanes(item: &ItemId, entry: &Entry) -> Result<(), UserError> {
    let mut labels = HashSet::new();
    let mut slots = HashSet::new();
    for overlay in &entry.overlays {
        if overlay.slot.trim().is_empty() || !slots.insert(overlay.slot.as_str()) {
            return Err(UserError::new(
                ErrorCode::OverlayInvalid,
                format!(
                    "Missing or duplicate slot in {} for overlay: {}",
                    entry.label, overlay.label
                ),
            )
            .at(*item));
        }
        if !labels.insert(overlay.label.as_str()) {
            return Err(UserError::new(
                ErrorCode::OverlayInvalid,
                format!(
                    "Two overlays of {} have the same name: {}",
                    entry.label, overlay.label
                ),
            )
            .at(*item));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
