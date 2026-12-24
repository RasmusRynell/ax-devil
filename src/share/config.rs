//! Settings validation and resolution for desktop Owner remote access (`remote.enabled` and `remote.password`).

use ::sessions::Secret;

/// The `remote.enabled` setting key: whether the desktop opens remote Owner access on startup.
pub const REMOTE_ENABLED_SETTING: &str = "remote.enabled";

/// The `remote.password` setting key: the configured Owner password (or `$NAME` reference).
pub const REMOTE_PASSWORD_SETTING: &str = "remote.password";

const PASSWORD_RULE: &str = "Must use printable ASCII characters without spaces.";

/// Rejects invalid `remote.password` values or enabling `remote.enabled` without a usable password.
pub(crate) fn validate_settings_patch(
    current: &settings::State,
    patch: &settings::Patch,
) -> Result<(), settings::Error> {
    let touches_remote = patch.set.contains_key(REMOTE_ENABLED_SETTING)
        || patch.reset.contains(REMOTE_ENABLED_SETTING)
        || patch.set.contains_key(REMOTE_PASSWORD_SETTING)
        || patch.reset.contains(REMOTE_PASSWORD_SETTING);
    if !touches_remote {
        return Ok(());
    }
    let invalid = |reason: &str| settings::Error {
        location: REMOTE_PASSWORD_SETTING.to_owned(),
        reason: reason.to_owned(),
        invalid: true,
    };
    if let Some(raw) = patch
        .set
        .get(REMOTE_PASSWORD_SETTING)
        .and_then(|value| value.as_str())
        && !raw.is_empty()
        && settings::reference(raw).is_none()
        && Secret::chosen(raw.to_owned()).is_err()
    {
        return Err(invalid(PASSWORD_RULE));
    }
    let next_enabled = if patch.reset.contains(REMOTE_ENABLED_SETTING) {
        false
    } else if let Some(value) = patch.set.get(REMOTE_ENABLED_SETTING) {
        value.as_bool().unwrap_or(false)
    } else {
        current
            .resolved(REMOTE_ENABLED_SETTING)
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
    };
    if !next_enabled {
        return Ok(());
    }
    let resolved = if patch.reset.contains(REMOTE_PASSWORD_SETTING) {
        String::new()
    } else if let Some(value) = patch.set.get(REMOTE_PASSWORD_SETTING) {
        let Some(raw) = value.as_str() else {
            return Ok(());
        };
        if let Some(name) = settings::reference(raw) {
            std::env::var(name).unwrap_or_default()
        } else {
            raw.to_owned()
        }
    } else {
        current
            .resolved(REMOTE_PASSWORD_SETTING)
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_default()
    };
    if resolved.is_empty() {
        return Err(invalid(
            "Set an owner password before enabling remote access on startup.",
        ));
    }
    if Secret::chosen(resolved).is_err() {
        return Err(invalid(PASSWORD_RULE));
    }
    Ok(())
}

/// Resolves `remote.password` from `settings`, returning `Ok(None)` when unset/empty.
pub(super) fn configured_secret(
    settings: &settings::State,
) -> Result<Option<Secret>, &'static str> {
    let raw = settings
        .resolved(REMOTE_PASSWORD_SETTING)
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default();
    if raw.is_empty() {
        Ok(None)
    } else {
        Secret::chosen(raw).map(Some)
    }
}
