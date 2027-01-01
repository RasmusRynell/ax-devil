//! What a plugin's command applies to: the closed set the manifest names and the listing sends to the page.

use serde::{Deserialize, Serialize};
use std::fmt;
use ts_rs::TS;

/// What a command applies to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum On {
    /// The application as a whole.
    App,
    /// A Video Item.
    Item,
    /// A lane.
    Lane,
}

impl fmt::Display for On {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::App => "app",
            Self::Item => "item",
            Self::Lane => "lane",
        })
    }
}
