//! A decoder: records in, Scenes out.

use std::{io, ops::ControlFlow};

use foundation::{CancelToken, Interrupt, MediaTime, Warning};
use scene::{Coverage, Fields, FilterPolicy, MatchBasis, Scene};

use crate::{Form, Values};

/// How a reader splits input into the records a decoder consumes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputMode {
    /// One complete document payload as a single record: CVAT, MOT, UVG-VCM, and document plugins.
    Document,
    /// A sequence of independent records (lines from a file, or messages from a live stream): ONVIF, ADF, and stream
    /// plugins.
    Stream,
}

/// What the host needs to know about a decoder without running it.
///
/// Decoders know nothing of the video or where their input comes from: they read records and emit Scenes, and the host
/// matches them to frames by the lane's [`MatchBasis`]. `bases` are the ones the decoder's records support;
/// `default_basis` is the one the host starts with. For a time-keyed decoder the Frame key of a record is its position
/// in the file (record k, frame k).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Spec {
    /// The decoder id that selects it; workspaces and the CLI name it.
    pub id: String,
    /// The id of the plugin the decoder ships as.
    pub plugin: String,
    /// What the user reads.
    pub name: String,
    /// One sentence on what the decoder reads, for the lists that offer it; `None` when it has none.
    pub description: Option<String>,
    /// File name endings the decoder reads: lowercase, with the dot. Empty requires an explicit selection. See
    /// `Handlers::decoders_for` for how they are compared.
    pub extensions: Vec<String>,
    /// Live topics or data source keys the decoder guarantees it can decode, ordered by preference (first is most
    /// preferred). Empty means none declared. See `Handlers::decoders_for_topic` for how they are compared.
    pub topics: Vec<String>,
    /// How a reader splits input into records for this decoder.
    pub input_mode: InputMode,
    /// Whether this decoder can consume a live stream of timestamped records.
    pub live: bool,
    /// The bases a lane may match this decoder's records by.
    pub bases: Vec<MatchBasis>,
    /// The recommended basis, one of `bases`.
    pub default_basis: MatchBasis,
    /// The options the decoder takes.
    pub options: Form,
    /// Changes whenever the decoder's output for the same file changes.
    pub version: u32,
}

/// One record of the input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Record<'a> {
    /// The record's bytes.
    pub bytes: &'a [u8],
    /// Where the record is in the input, from 1: the line number of a line, 0 for a whole file.
    pub position: u64,
    /// When the source captured the record, if it says.
    pub capture_time: Option<MediaTime>,
}

/// The records fed to a decoder by a reader (a file reader, a live stream, or memory).
pub trait Input {
    /// The next record, or `None` at the end. The record is valid until the next call.
    fn next(&mut self, cancel: &CancelToken) -> Result<Option<Record<'_>>, Interrupt<DecodeError>>;

    /// A streaming reader over the whole document when the source can provide one without buffering the entire
    /// document in memory. Returns `None` when the caller should read through [`next`](Self::next) instead.
    fn document_reader(
        &mut self,
        _cancel: &CancelToken,
    ) -> Result<Option<Box<dyn io::Read + Send>>, Interrupt<DecodeError>> {
        Ok(None)
    }
}

/// Why a whole file could not be decoded: words for the user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodeError(pub String);

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DecodeError {}

/// What a finished decode reports besides its Scenes.
#[derive(Clone, Debug, PartialEq)]
pub struct DecodeSummary {
    /// Problems that did not stop the decode.
    pub warnings: Vec<Warning>,
    /// The class filters this file's content calls for.
    pub filter: FilterPolicy,
    /// What the file says about itself, kept with the track by the scene store; empty when the decoder reads none.
    pub metadata: Fields,
    /// What the file says about frames it has no Scene for.
    pub coverage: Coverage,
}

/// How a sample with the start key of an earlier one joins it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OnEqualKey {
    /// The sample's contents are added to what the key already holds.
    Merge,
    /// The sample replaces what the key held.
    Replace,
}

/// What a file says about itself; given early it lets the host publish samples while the decode runs.
#[derive(Clone, Debug, PartialEq)]
pub struct Header {
    /// The class filters this file's content calls for.
    pub filter: FilterPolicy,
    /// What the file says about frames it has no Scene for.
    pub coverage: Coverage,
    /// What the file says about itself, kept with the track by the scene store.
    pub metadata: Fields,
}

/// Where every decoder puts its Scenes; the host groups, orders, stores and publishes them.
pub trait SceneSink {
    /// At most once, before the first sample. Without it the host publishes at the end. A decoder that calls it
    /// returns the same values in its [`DecodeSummary`].
    fn header(&mut self, header: Header);

    /// Takes one Scene. `Break` means the host cannot take more (store full or failed, or the decode was
    /// cancelled): the decoder stops at once and returns what it has, which the host ignores.
    fn sample(&mut self, scene: Scene, on_equal_key: OnEqualKey) -> ControlFlow<()>;

    /// The record at `position` (see [`Record::position`]) could not be decoded. The host counts these and shows one
    /// warning naming the first few reasons, so an [`InputMode::Stream`] decoder reports each bad record here. The
    /// record keeps its place among the file's records, so the Frame key of the ones after it does not move.
    fn skip(&mut self, position: u64, reason: String);

    /// A problem found while decoding, shown to the user. A warning goes here or into the [`DecodeSummary`], not
    /// both; the host shows both.
    fn warn(&mut self, warning: Warning);
}

/// Turns input records into Scenes.
pub trait Decoder: Send + Sync {
    /// What the host needs to know about the decoder.
    fn spec(&self) -> &Spec;

    /// SHA-256 of the code that makes the Scenes when that code is not part of the app, such as a plugin's
    /// manifest and files. It is part of the identity of the scene cache: another hash rebuilds. `None` for built-ins.
    fn code_hash(&self) -> Option<[u8; 32]> {
        None
    }

    /// Reads `input`, handing each Scene to `sink`. Frame-keyed decoders give ascending frames, one Scene per
    /// frame; time-keyed ones give them in record order. `options` fit [`Spec::options`].
    fn decode(
        &self,
        input: &mut dyn Input,
        options: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>>;
}
