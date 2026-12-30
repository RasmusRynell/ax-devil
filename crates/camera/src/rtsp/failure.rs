//! What an RTSP failure says: a closed vocabulary of fixed phrases.
//!
//! Retina's error text quotes what it was given and what the camera answered (the request URL with its query, a
//! header value, a response body), and a `CameraError` detail is shown to people and written to logs. So no word of
//! retina's text is ever copied: [`Cause::of`] reads it only to choose one of the variants below, and [`Cause::words`]
//! returns constants and numbers. A leak is impossible by construction, whatever the camera echoes back.

use crate::error::ErrorKind;

/// Where in an RTSP connection a step failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
    /// The DESCRIBE that opens the session; a failure without a status is a connection that was never made.
    Describe,
    /// Setting up one stream.
    Setup,
    /// Starting playback.
    Play,
    /// Reading the playing stream.
    Stream,
}

impl Step {
    /// The kind of a failure that has no response status: what the step failing at this point means.
    pub(super) const fn otherwise(self) -> ErrorKind {
        match self {
            Self::Describe => ErrorKind::Unreachable,
            Self::Setup | Self::Play | Self::Stream => ErrorKind::Lost,
        }
    }

    const fn at(self) -> &'static str {
        match self {
            Self::Describe => "while describing the stream",
            Self::Setup => "while setting up the stream",
            Self::Play => "while starting the stream",
            Self::Stream => "while playing the stream",
        }
    }
}

/// Why a step failed, as far as it is worth telling.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Cause {
    /// A response with this status.
    Status(u16),
    /// The answer is not valid RTSP.
    Framing,
    /// The answer to DESCRIBE has a content type that is not a stream description.
    ContentType,
    /// The stream description or a header of the answer cannot be understood.
    Description,
    /// No connection could be made.
    Connect,
    /// The connection broke while reading or writing.
    Io,
    /// Retina gave up waiting.
    Timeout,
    /// The camera uses something retina does not support.
    Unsupported,
    /// Anything else.
    Other,
}

impl Cause {
    /// The variant for retina's `status` and message `text`. The text only selects; none of it is kept.
    pub(super) fn of(status: Option<u16>, text: &str) -> Self {
        let first = text.lines().next().unwrap_or_default();
        if first.contains("content type") {
            Self::ContentType
        } else if let Some(status) = status {
            Self::Status(status)
        } else if first.starts_with("RTSP framing error") {
            Self::Framing
        } else if first.starts_with("Unable to connect") {
            Self::Connect
        } else if first.starts_with("Error reading from") || first.starts_with("Error writing to") {
            Self::Io
        } else if first.starts_with("Timeout") {
            Self::Timeout
        } else if first.starts_with("Unsupported") {
            Self::Unsupported
        } else if first.contains("SDP") || first.contains("Unparseable") || first.contains("header")
        {
            Self::Description
        } else {
            Self::Other
        }
    }

    /// Fixed words for the cause at `step`; only a status code is a number of the camera's own.
    pub(super) fn words(self, step: Step) -> String {
        let at = step.at();
        match self {
            Self::Status(status) => format!("the camera answered {status} {at}"),
            Self::Framing => format!("the camera's answer is not valid RTSP {at}"),
            Self::ContentType => format!("the camera's answer has an unexpected content type {at}"),
            Self::Description => format!("the camera's answer cannot be understood {at}"),
            Self::Connect => format!("no connection could be made {at}"),
            Self::Io => format!("the connection broke {at}"),
            Self::Timeout => format!("the camera did not answer in time {at}"),
            Self::Unsupported => format!("the camera uses something that is not supported {at}"),
            Self::Other => format!("the stream failed {at}"),
        }
    }
}

/// The words for a retina failure at `step`.
pub(super) fn words(step: Step, error: &retina::Error) -> String {
    Cause::of(error.status_code(), &error.to_string()).words(step)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_name_the_problem_and_stage_without_quoting_the_url_or_camera() {
        let check = |step, status, text, problem: &str, stage: &str| {
            let words = Cause::of(status, text).words(step);
            assert!(words.contains(problem) && words.contains(stage), "{words}");
            for secret in [
                "SECRET",
                "URLPASS",
                "token",
                "session",
                "rtsp://",
                "127.0.0.1",
            ] {
                assert!(!words.contains(secret), "{secret} in {words}");
            }
        };
        check(
            Step::Describe,
            Some(200),
            "200 response to DESCRIBE: rtsp://root:URLPASS@127.0.0.1/s?token=SECRET has unexpected content type /s;session=SECRET",
            "content type",
            "describing",
        );
        check(
            Step::Describe,
            Some(404),
            "404 response to DESCRIBE: SECRET",
            "404",
            "describing",
        );
        check(
            Step::Describe,
            None,
            "Unable to connect to rtsp://u:URLPASS@h/s?token=SECRET",
            "connection",
            "describing",
        );
        check(
            Step::Setup,
            None,
            "Invalid argument: SECRET header SDP",
            "understood",
            "setting up",
        );
        check(
            Step::Setup,
            None,
            "Unsupported: codec SECRET",
            "supported",
            "setting up",
        );
        check(Step::Play, None, "Timeout: SECRET", "time", "starting");
        check(
            Step::Stream,
            None,
            "RTSP framing error: SECRET",
            "valid RTSP",
            "playing",
        );
        check(
            Step::Stream,
            None,
            "Error reading from RTSP peer: SECRET\n\nconn: SECRET",
            "connection",
            "playing",
        );
        check(
            Step::Stream,
            None,
            "Failed precondition: SECRET",
            "failed",
            "playing",
        );
        assert_eq!(Step::Describe.otherwise(), ErrorKind::Unreachable);
        assert_eq!(Step::Play.otherwise(), ErrorKind::Lost);
    }
}
