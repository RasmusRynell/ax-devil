//! Axis Analytics Data Format (ADF), beta and v1: JSON, one object per line, as frames or as consolidated tracks.
//!
//! A line of v1 may start with a timestamp column and a tab, which is dropped; a beta line may not. A bad line of a
//! frame file is skipped; a bad line of a consolidated file fails the whole file.

mod consolidated;
mod frame;
mod parse;
mod snapshot;

use std::sync::Arc;

use foundation::{CancelToken, Interrupt, Warning};
use handler_api::{
    DecodeError, DecodeSummary, Decoder, Form, Header, Input, InputMode, OnEqualKey, SceneSink,
    Spec, Values,
};
use memchr::memchr;
use parse::{Object, object};
use scene::{Coverage, Fields, FilterPolicy, MatchBasis, Scene};

use super::{ClassFilter, FACES, axis_filters};

/// The `Spec::version` of all four ADF decoders, which share their reading code: raise it whenever any of them gives
/// other output for the same file.
const VERSION: u32 = 9;

const BAGS: ClassFilter = ("show_bags", "Bags", "bag");

/// Which ADF format a decoder reads, which decides the order of its last two class filters and its filter policy's name.
#[derive(Clone, Copy)]
enum Format {
    /// Bags, then Faces.
    V1,
    /// Faces, then Bags.
    Beta,
}

impl Format {
    fn filters(self) -> FilterPolicy {
        match self {
            Self::V1 => axis_filters("adf_v1_frame", &[BAGS, FACES]),
            Self::Beta => axis_filters("adf_beta", &[FACES, BAGS]),
        }
    }
}

/// What a line of a file is.
#[derive(Clone, Copy)]
enum Lines {
    /// A frame: its Scene replaces an earlier one of its time, and its place in the file is its frame.
    Frames,
    /// Tracks: their observations are Scenes of their own times, which join the others of that time.
    Tracks,
    /// Snapshots: sparse object crops that join other snapshots at the same time and skip bad lines.
    Snapshots,
}

impl Lines {
    fn on_equal_key(self) -> OnEqualKey {
        match self {
            Self::Frames => OnEqualKey::Replace,
            Self::Tracks | Self::Snapshots => OnEqualKey::Merge,
        }
    }
}

/// Reads one object of a line into the Scenes it gives, noting what the file's warnings should say.
type Read = fn(&Object, &mut Notes) -> Result<Vec<Scene>, String>;

/// What the records that were read had in them that is worth a warning.
#[derive(Default)]
struct Notes {
    /// Beta records whose frames are at different times.
    differing_times: usize,
    /// Beta observations that had a world velocity, which is not shown.
    world_velocity: usize,
}

impl Notes {
    /// The warning for each kind of note, if any were made.
    fn warnings(&self) -> [Option<Warning>; 2] {
        let warning = |count: usize, problem: &str, consequence: &str| {
            (count > 0).then(|| Warning {
                problem: problem.to_owned(),
                reasons: Vec::new(),
                consequence: consequence.to_owned(),
                more_reasons: false,
            })
        };
        [
            warning(
                self.differing_times,
                "Records with frames at different times",
                "Each is one Scene over its whole time range.",
            ),
            warning(
                self.world_velocity,
                "Observations with a world velocity",
                "It is not shown.",
            ),
        ]
    }
}

/// One of the four ADF decoders.
struct AdfDecoder {
    spec: Spec,
    read: Read,
    lines: Lines,
    /// Whether a line may start with a timestamp column and a tab.
    tsv_prefix: bool,
    /// The format the decoder reads.
    format: Format,
}

/// Every ADF decoder: beta, then v1, each as frames and as consolidated tracks.
pub(crate) fn decoders() -> Vec<Arc<dyn Decoder>> {
    let adf =
        |id, plugin, name, topics: &[&str], format, lines, read, tsv_prefix| -> Arc<dyn Decoder> {
            Arc::new(AdfDecoder::new(
                id, plugin, name, topics, format, lines, read, tsv_prefix,
            ))
        };
    vec![
        adf(
            "ADF_BETA_FRAME",
            "adf-v1-beta",
            "ADF v1 Beta Frame",
            &["com.axis.analytics_scene_description.v0.beta"],
            Format::Beta,
            Lines::Frames,
            frame::read_beta,
            false,
        ),
        adf(
            "ADF_BETA_CONSOLIDATED",
            "adf-v1-beta",
            "ADF v1 Beta Consolidated",
            &["com.axis.consolidated_track.v1.beta"],
            Format::Beta,
            Lines::Tracks,
            |record, notes| consolidated::read(record, false, notes),
            false,
        ),
        adf(
            "ADF_V1_FRAME",
            "adf-v1",
            "ADF v1 Frame",
            &["com.axis.scene.frame.v1"],
            Format::V1,
            Lines::Frames,
            frame::read_v1,
            true,
        ),
        adf(
            "ADF_V1_CONSOLIDATED",
            "adf-v1",
            "ADF v1 Consolidated Tracks",
            &["com.axis.scene.object_track.v1"],
            Format::V1,
            Lines::Tracks,
            |record, notes| consolidated::read(record, true, notes),
            true,
        ),
        adf(
            "ADF_V1_OBJECT_SNAPSHOT",
            "adf-v1",
            "ADF v1 Object Snapshot",
            &["com.axis.scene.object_snapshot.v1"],
            Format::V1,
            Lines::Snapshots,
            snapshot::read_v1,
            true,
        ),
    ]
}

impl AdfDecoder {
    #[allow(clippy::too_many_arguments)] // private factory for the five built-in ADF variants
    fn new(
        id: &str,
        plugin: &str,
        name: &str,
        topics: &[&str],
        format: Format,
        lines: Lines,
        read: Read,
        tsv_prefix: bool,
    ) -> Self {
        let (bases, default_basis) = match lines {
            Lines::Frames => (vec![MatchBasis::Time, MatchBasis::Frame], MatchBasis::Time),
            Lines::Tracks | Lines::Snapshots => (vec![MatchBasis::Time], MatchBasis::Time),
        };
        Self {
            spec: Spec {
                id: id.to_owned(),
                plugin: plugin.to_owned(),
                name: name.to_owned(),
                extensions: vec![".jsonl".to_owned(), ".json".to_owned()],
                topics: topics.iter().map(|&topic| topic.to_owned()).collect(),
                description: None,
                input_mode: InputMode::Stream,
                live: matches!(lines, Lines::Frames | Lines::Snapshots),
                bases,
                default_basis,
                options: Form::default(),
                version: VERSION,
            },
            read,
            lines,
            tsv_prefix,
            format,
        }
    }
}

impl Decoder for AdfDecoder {
    fn spec(&self) -> &Spec {
        &self.spec
    }

    fn decode(
        &self,
        input: &mut dyn Input,
        _options: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
        let filter = self.format.filters();
        sink.header(Header {
            filter: filter.clone(),
            coverage: Coverage::Sparse,
            metadata: Fields::new(),
        });
        let mut notes = Notes::default();
        let mut told = [false; 2];
        'records: while let Some(record) = input.next(cancel)? {
            let read = parse_line(record.bytes, self.tsv_prefix)
                .and_then(|value| (self.read)(object(&value, "the line")?, &mut notes));
            match read {
                Ok(scenes) => {
                    for (told, warning) in told.iter_mut().zip(notes.warnings()) {
                        if let (false, Some(warning)) = (*told, warning) {
                            *told = true;
                            sink.warn(warning);
                        }
                    }
                    for scene in scenes {
                        if sink.sample(scene, self.lines.on_equal_key()).is_break() {
                            break 'records;
                        }
                    }
                }
                Err(reason) => match self.lines {
                    Lines::Frames | Lines::Snapshots => sink.skip(record.position, reason),
                    Lines::Tracks => {
                        return Err(Interrupt::Failed(DecodeError(format!(
                            "Line {}: {reason}",
                            record.position
                        ))));
                    }
                },
            }
        }
        Ok(DecodeSummary {
            warnings: Vec::new(),
            filter,
            metadata: Fields::new(),
            coverage: Coverage::Sparse,
        })
    }
}

/// The JSON of a line, without the timestamp column and tab that may come before it when `tsv_prefix` allows one.
fn parse_line(line: &[u8], tsv_prefix: bool) -> Result<serde_json::Value, String> {
    let json = match memchr(b'\t', line) {
        // JSON does not start with a timestamp, and tabs inside an object are only spacing.
        Some(tab) if tsv_prefix && line.first() != Some(&b'{') => &line[tab + 1..],
        _ => line,
    };
    if json.trim_ascii().is_empty() {
        return Err("the line has a timestamp column but no JSON after it".to_owned());
    }
    serde_json::from_slice(json).map_err(|error| format!("invalid JSON: {error}"))
}
