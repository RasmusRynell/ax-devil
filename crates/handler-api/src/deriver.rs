//! What a derived-lane handler is: reads a bundle of already-decoded lanes (and optionally the video) and emits
//! Scenes into a [`SceneSink`].

use foundation::{CancelToken, Interrupt};
use scene::MatchBasis;

use crate::{Bundle, DecodeError, DecodeSummary, Form, SceneSink, Values};

/// What the host needs to know about a derived-lane handler.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeriverSpec {
    /// Handler id, unique across all handlers.
    pub id: String,
    /// Plugin id, or the built-in group name.
    pub plugin: String,
    /// What the user reads.
    pub name: String,
    /// One sentence on what the handler derives, if declared.
    pub description: Option<String>,
    /// What a lane may match the derived Scenes to video frames by.
    pub bases: Vec<MatchBasis>,
    /// The basis a lane starts with; must be one of `bases`.
    pub default_basis: MatchBasis,
    /// The options the handler takes.
    pub options: Form,
    /// Bumped when the Scenes produced for the same inputs change; part of the scene cache identity.
    pub version: u32,
}

/// Derives a lane's Scenes from a [`Bundle`] of other lanes (and optionally the video).
pub trait Deriver: Send + Sync {
    /// What the host needs to know about the deriver.
    fn spec(&self) -> &DeriverSpec;

    /// SHA-256 of the code that makes the Scenes when that code is not part of the app, such as a plugin's
    /// manifest and files. It is part of the identity of the scene cache: another hash rebuilds. `None` for built-ins.
    fn code_hash(&self) -> Option<[u8; 32]> {
        None
    }

    /// Reads `bundle`, handing each derived Scene to `sink`. `options` fit [`DeriverSpec::options`].
    fn derive(
        &self,
        bundle: &Bundle,
        options: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>>;
}
