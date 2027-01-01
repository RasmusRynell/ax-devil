//! Reading the task and command handlers and the lane inputs of a task or a `lanes` decoder, and checking what
//! they refer to.

use std::collections::HashSet;

use handler_api::On;
use serde_json::Value;

use super::Fields;
use crate::{CommandHandler, Handler, LaneInputs, ManifestError, SkippedHandler, TaskHandler};

impl Fields<'_> {
    /// The `lanes` list and optional `video` flag.
    pub(super) fn lane_inputs(&mut self, require_lanes: bool) -> Result<LaneInputs, ManifestError> {
        let Value::Array(items) = self.take("lanes")? else {
            return Err(self.error("lanes", "must be a list"));
        };
        if require_lanes && items.is_empty() {
            return Err(self.error("lanes", "must name at least one lane"));
        }
        let mut lanes: Vec<(String, String)> = Vec::with_capacity(items.len());
        for (index, item) in items.into_iter().enumerate() {
            let at = self.path(&format!("lanes[{index}]"));
            let Value::Object(mut map) = item else {
                return Err(ManifestError::new(at, "must be an object"));
            };
            let mut read = Fields::new(&mut map, format!("{at}."));
            let key = read.key()?;
            let label = read.non_empty("label")?;
            read.finish()?;
            if lanes.iter().any(|(other, _)| *other == key) {
                return Err(ManifestError::new(
                    format!("{at}.key"),
                    format!("'{key}' is declared twice"),
                ));
            }
            lanes.push((key, label));
        }
        Ok(LaneInputs {
            lanes,
            video: self.optional_bool("video")?,
        })
    }

    pub(super) fn task(&mut self) -> Result<TaskHandler, ManifestError> {
        Ok(TaskHandler {
            id: self.id("id")?,
            name: self.non_empty("name")?,
            description: self.optional_non_empty("description")?,
            inputs: self.lane_inputs(false)?,
            options: self.form("options", false)?,
        })
    }

    pub(super) fn command(&mut self) -> Result<CommandHandler, ManifestError> {
        let id = self.id("id")?;
        let title = self.non_empty("title")?;
        let on = self.string("on")?;
        let on: On = serde_json::from_value(on.clone().into())
            .map_err(|_| self.error("on", format!("'{on}' is not app, item or lane")))?;
        Ok(CommandHandler {
            id,
            title,
            on,
            shortcut: self.optional_non_empty("shortcut")?,
            runs: self.id("runs")?,
        })
    }
}

/// Sets aside commands that refer to something that is not a derived_lane or task of this plugin.
pub(super) fn resolve(handlers: Vec<Handler>) -> (Vec<Handler>, Vec<SkippedHandler>) {
    let mut skipped = Vec::new();
    let runnable: HashSet<String> = handlers
        .iter()
        .filter(|handler| matches!(handler, Handler::DerivedLane(_) | Handler::Task(_)))
        .map(|handler| handler.id().to_owned())
        .collect();
    let (handlers, unresolved): (Vec<_>, Vec<_>) = handlers.into_iter().partition(|handler| {
        !matches!(handler, Handler::Command(command) if !runnable.contains(&command.runs))
    });
    for handler in &unresolved {
        if let Handler::Command(command) = handler {
            skipped.push(SkippedHandler {
                kind: handler.kind().to_owned(),
                id: Some(handler.id().to_owned()),
                reason: format!(
                    "runs '{}', which is not a derived_lane or task of this plugin",
                    command.runs
                ),
            });
        }
    }
    (handlers, skipped)
}
