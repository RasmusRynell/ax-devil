//! A plugin's derived-lane handler as a [`Deriver`]: reads a bundle of already-decoded lanes (and optionally the
//! video) and emits Scenes.

use std::sync::Arc;

use foundation::{CancelToken, Interrupt};
use handler_api::{Bundle, DecodeError, DecodeSummary, Deriver, DeriverSpec, SceneSink, Values};
use serde_json::json;

use crate::{
    DerivedLaneHandler, LaneInputs, PROTOCOL, decoder::finish_run, lanes, program::Program,
    records::Records,
};

/// A derived-lane handler that runs an installed plugin's process.
pub struct PluginDeriver {
    program: Arc<Program>,
    inputs: LaneInputs,
    spec: DeriverSpec,
}

impl PluginDeriver {
    /// The deriver for `handler`, which `program`'s plugin declares.
    pub fn new(program: Arc<Program>, handler: &DerivedLaneHandler) -> Self {
        let spec = DeriverSpec {
            id: handler.id.clone(),
            plugin: program.manifest().id.clone(),
            name: handler.name.clone(),
            description: handler.description.clone(),
            bases: handler.bases.clone(),
            default_basis: handler.default_basis,
            options: handler.options.clone(),
            version: 2,
        };
        Self {
            program,
            inputs: handler.inputs.clone(),
            spec,
        }
    }

    /// The program this handler shares with the rest of its plugin.
    pub fn program(&self) -> &Arc<Program> {
        &self.program
    }
}

impl Deriver for PluginDeriver {
    fn spec(&self) -> &DeriverSpec {
        &self.spec
    }

    /// A plugin whose files cannot be hashed has no identity (`None`), and then [`derive`](Deriver::derive)
    /// refuses to run it, so nothing is built or cached under a missing identity.
    fn code_hash(&self) -> Option<[u8; 32]> {
        self.program.code_hash().ok()
    }

    fn derive(
        &self,
        bundle: &Bundle,
        options: &Values,
        sink: &mut dyn SceneSink,
        cancel: &CancelToken,
    ) -> Result<DecodeSummary, Interrupt<DecodeError>> {
        cancel.check()?;
        let failed = |reason: String| Interrupt::Failed(DecodeError(reason));
        self.program
            .code_hash()
            .map_err(|error| failed(format!("The plugin's files cannot be read: {error}")))?;
        self.inputs.check(bundle).map_err(failed)?;
        let wire_input = lanes::input(bundle).map_err(failed)?;
        let request = json!({
            "protocol": PROTOCOL,
            "op": "derive",
            "handler": self.spec.id,
            "input": wire_input,
            "options": options.declared(),
            "settings": self.program.settings(),
        });
        let mut records = Records::new(sink);
        let end = self
            .program
            .run(&self.spec.id, &request, &mut records, cancel);
        finish_run(end, records.finish())
    }
}
