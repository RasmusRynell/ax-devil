//! Credentials of a Live Stream Item: the redacted password type and `$NAME` references, which are expanded silently
//! when the item resolves.

use serde::{Deserialize, Serialize, Serializer, ser::Error as _};
use std::{fmt, sync::Arc};
use ts_rs::TS;

/// A password or other secret. `Debug` prints `***` and there is no `Display`, so it cannot reach a log by accident.
/// It is read from a request as typed, but serializes only when [`shareable`](Self::shareable) and fails otherwise,
/// so a literal never reaches a client or a message. Only [`expose`](Self::expose) reads it, where it is saved or sent.
#[derive(Clone, Default, PartialEq, Eq, Deserialize, TS)]
#[ts(type = "string", rename = "WireSecret")]
pub struct Secret(String);

impl Secret {
    /// Wraps `value`.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The secret itself; call it only where it is written to a workspace file or sent to its host.
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// Whether there is no secret.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The text when it is a `$NAME` reference, which names a secret instead of holding one and so may be shown.
    pub fn as_reference(&self) -> Option<&str> {
        reference(&self.0).map(|_| self.0.as_str())
    }

    /// This secret as a client may be shown it: an empty one as empty (so a form can tell it from a literal) and a
    /// `$NAME` reference as it is; `None` for a literal, which never leaves the host.
    pub fn shareable(&self) -> Option<Self> {
        (self.is_empty() || self.as_reference().is_some()).then(|| self.clone())
    }
}

impl Serialize for Secret {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.shareable() {
            Some(shown) => serializer.serialize_str(&shown.0),
            None => Err(S::Error::custom("a literal secret is never serialized")),
        }
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

/// The variable name if the whole `text` is a reference such as `$ADDRESS`.
pub(crate) fn reference(text: &str) -> Option<&str> {
    let name = text.strip_prefix('$')?;
    let mut chars = name.chars();
    let first = chars.next()?;
    let valid = (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    valid.then_some(name)
}

/// Looks up an environment variable by name.
type Lookup = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// Where `$NAME` references get their values, if anywhere. Cheap to clone.
#[derive(Clone)]
pub struct Environment {
    lookup: Option<Lookup>,
}

impl fmt::Debug for Environment {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Environment").finish_non_exhaustive()
    }
}

impl Environment {
    /// An environment that gives `lookup(name)` for a variable.
    pub fn new(lookup: impl Fn(&str) -> Option<String> + Send + Sync + 'static) -> Self {
        Self {
            lookup: Some(Arc::new(lookup)),
        }
    }

    /// The process's environment variables.
    pub fn of_process() -> Self {
        Self::new(|name| std::env::var(name).ok())
    }

    /// An environment with no variables: a reference stays the literal text it was typed as. For a remote viewer,
    /// whose text must never read this machine's environment.
    pub fn literal() -> Self {
        Self { lookup: None }
    }

    /// `text`, or what the variable gives when it is a reference; empty when the variable is unset. Nothing asks
    /// first, as in the reference app. A literal environment gives `text` as it is.
    pub(crate) fn expand(&self, text: &str) -> String {
        match (reference(text), &self.lookup) {
            (Some(name), Some(lookup)) => lookup(name).unwrap_or_default(),
            _ => text.to_owned(),
        }
    }
}
