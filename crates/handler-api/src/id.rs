//! Handler ids in the registry, at rest and in plugin requests.
//! A bare registry id always belongs to the built-ins. Only CLI input performs alias lookup.

use std::borrow::Cow;

/// Include the owning provider explicitly in files and portable invocations.
pub fn qualified(id: &str) -> Cow<'_, str> {
    if id.contains('.') {
        Cow::Borrowed(id)
    } else {
        Cow::Owned(format!("builtin.{id}"))
    }
}

/// The registry id for a qualified name. Never infer another provider when a plugin is missing.
pub fn registered(id: &str) -> &str {
    id.strip_prefix("builtin.")
        .filter(|name| !name.contains('.'))
        .unwrap_or(id)
}

/// The name as written in the declaring manifest. Neither component can contain a dot.
pub fn local(id: &str) -> &str {
    id.split_once('.').map_or(id, |(_, name)| name)
}
