use std::fmt;
use tracing_subscriber::{
    field::RecordFields,
    fmt::{
        FormatFields,
        format::{DefaultFields, Writer},
    },
};

/// Check the complete fields of an event or span before either sink sees them. A credential can span several
/// formatting calls or contain spaces and quotes. Omit the whole payload when that happens. The level, target
/// and location still identify the event.
pub(super) struct SafeFields;

impl<'writer> FormatFields<'writer> for SafeFields {
    fn format_fields<R: RecordFields>(
        &self,
        mut writer: Writer<'writer>,
        fields: R,
    ) -> fmt::Result {
        let mut text = String::new();
        DefaultFields::new().format_fields(Writer::new(&mut text), fields)?;
        writer.write_str(if contains_credentials(&text) {
            "[redacted]"
        } else {
            &text
        })
    }
}

fn contains_credentials(text: &str) -> bool {
    // URL logins, queries and fragments can carry credentials, including an encoded desktop link.
    if text.split_whitespace().any(|word| {
        matches!(word, "--password" | "--mqtt-password")
            || word
                .split_once("://")
                .is_some_and(|(_, url)| url.contains(['@', '?', '#']))
    }) {
        return true;
    }
    // Match tracing fields, JSON keys (also in debug strings), and HTTP headers.
    text.match_indices(['=', ':']).any(|(at, _)| {
        let name = text[..at]
            .trim_end_matches([' ', '\t', '\\', '"', '\''])
            .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .next()
            .unwrap_or_default()
            .trim_start_matches('-');
        [
            "password",
            "mqtt-password",
            "pass",
            "username",
            "token",
            "secret",
            "ticket",
            "authorization",
            "cookie",
            "x-seat-token",
            "x-join-link",
            "join",
        ]
        .iter()
        .any(|key| name.eq_ignore_ascii_case(key))
    })
}
