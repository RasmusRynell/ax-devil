//! Logging for the whole backend: modules log through `tracing` macros and never print.
//!
//! The console (stderr, so stdout stays free for the readiness line) always receives the log; a plain file in the
//! logs folder receives it too when it can be opened. The file is rotated at 25 MiB, keeping 10 backups.
//! Every line carries the source file and line of the event. Dependencies are quieted to warnings, whatever the level.
//!
//! Retina's records never reach the console or the file: its messages quote the request URL and what the camera
//! answered, and the camera crate words its failures itself. The caller's own layer (`init`'s `extra`) still sees them.
//!
//! The console and file omit fields that look like credentials or private links. Keep secrets out of events at the
//! source too, since arbitrary free text can hide secrets and the caller's extra layer sees the original event.

mod fields;
mod rotating;

use rotating::RotatingFile;
use std::{path::Path, str::FromStr, sync::Mutex};
use tracing::level_filters::LevelFilter;
use tracing_subscriber::{
    Layer, Registry, filter::Targets, layer::SubscriberExt, registry::LookupSpan,
    util::SubscriberInitExt,
};

/// The verbosity chosen with the global `--log-level` flag.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Level {
    /// Everything, including per-step diagnostics.
    Debug,
    /// Normal operation. The default.
    #[default]
    Info,
    /// Problems the app recovered from.
    Warning,
    /// Failures only.
    Error,
}

impl FromStr for Level {
    type Err = String;

    fn from_str(name: &str) -> Result<Self, String> {
        match name.to_ascii_uppercase().as_str() {
            "DEBUG" => Ok(Self::Debug),
            "INFO" => Ok(Self::Info),
            "WARNING" => Ok(Self::Warning),
            "ERROR" => Ok(Self::Error),
            _ => Err(format!(
                "unknown log level {name:?}; use DEBUG, INFO, WARNING or ERROR"
            )),
        }
    }
}

impl Level {
    fn filter(self) -> LevelFilter {
        match self {
            Self::Debug => LevelFilter::DEBUG,
            Self::Info => LevelFilter::INFO,
            Self::Warning => LevelFilter::WARN,
            Self::Error => LevelFilter::ERROR,
        }
    }

    /// The chosen level for the app's own events; dependencies are never more verbose than warnings.
    fn targets(self) -> Targets {
        let dependency = self.filter().min(LevelFilter::WARN);
        let quiet = NOISY_TARGETS.iter().fold(
            Targets::new().with_default(self.filter()),
            |targets, target| targets.with_target(*target, dependency),
        );
        SILENT_TARGETS
            .iter()
            .fold(quiet, |targets, target| {
                targets.with_target(*target, LevelFilter::OFF)
            })
            // Targets match by prefix, so `log` would also match this crate; the longer name wins.
            .with_target(module_path!(), self.filter())
    }
}

/// Targets whose events are limited to warnings, as Python limits urllib3 and the other chatty libraries. A target
/// matches its sub-modules, and `hyper` and `tokio` also cover `hyper_util` and the `tokio_*` crates. `log` is where
/// `reqwest` and `tungstenite`, which log through the `log` crate, arrive; the app itself logs through `tracing` only.
const NOISY_TARGETS: &[&str] = &[
    "axum",
    "hyper",
    "log",
    "mio",
    "reqwest",
    "rustls",
    "tokio",
    "tower",
    "tungstenite",
];

/// Targets that are never logged. Retina's messages quote the request URL (its query, a path parameter, a login) and
/// the camera's answer, free text that cannot be redacted by recognising it, so none of it is written. The camera
/// crate words a failed stream in a closed vocabulary, and a layer of the caller's own may still read retina's records.
const SILENT_TARGETS: &[&str] = &["retina"];

/// The size at which the log file is rotated.
const ROTATE_BYTES: u64 = 25 << 20;
/// How many rotated log files are kept besides the live one.
const BACKUPS: usize = 10;

/// The line format shared by the console and the file: every line carries the source file and line of its event.
fn lines<S>() -> tracing_subscriber::fmt::Layer<S, fields::SafeFields>
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    tracing_subscriber::fmt::layer()
        .fmt_fields(fields::SafeFields)
        .with_file(true)
        .with_line_number(true)
}

type BoxedLayer = Box<dyn Layer<Registry> + Send + Sync>;

/// The layers of the app's logging, each carrying its own filter and none unfiltered, so that no combination (a file
/// that is absent or cannot be opened, say) leaves a callsite enabled that every layer would refuse. The error is the
/// failure to open `file`, if any.
fn layers<L>(
    level: Level,
    file: Option<&Path>,
    extra: L,
) -> (Vec<BoxedLayer>, Option<std::io::Error>)
where
    L: Layer<Registry> + Send + Sync + 'static,
{
    let mut layers: Vec<BoxedLayer> = vec![
        Box::new(extra),
        Box::new(
            lines()
                .with_writer(std::io::stderr)
                .with_filter(level.targets()),
        ),
    ];
    let opened = file.map(|file| {
        file.parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| RotatingFile::open(file, ROTATE_BYTES, BACKUPS))
    });
    let failure = match opened {
        None => None,
        Some(Ok(handle)) => {
            layers.push(Box::new(
                lines()
                    .with_ansi(false)
                    .with_writer(Mutex::new(handle))
                    .with_filter(level.targets()),
            ));
            None
        }
        Some(Err(error)) => Some(error),
    };
    (layers, failure)
}

/// Starts logging to the console and, when it can be opened, to `file` (its folder is created). `extra` is the caller's
/// own layer, for a crate that must react to a dependency's record; it must carry a filter of its own, as it adds to
/// what is enabled. Call once at startup.
pub fn init<L>(level: Level, file: Option<&Path>, extra: L)
where
    L: Layer<Registry> + Send + Sync + 'static,
{
    let (layers, failure) = layers(level, file, extra);
    tracing_subscriber::registry().with(layers).init();
    if let (Some(file), Some(error)) = (file, failure) {
        tracing::warn!(
            "Logging to the console only; cannot open {}: {error}",
            file.display()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Buffer(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Buffer {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn logged(level: Level, emit: impl FnOnce()) -> String {
        let buffer = Buffer::default();
        let writer = buffer.clone();
        let subscriber = tracing_subscriber::registry().with(
            lines()
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .with_filter(level.targets()),
        );
        tracing::subscriber::with_default(subscriber, emit);
        let bytes = buffer.0.lock().unwrap().clone();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn a_line_names_its_source_file_and_line() {
        let out = logged(Level::Info, || tracing::info!("opened"));
        assert!(out.contains("opened"), "{out}");
        assert!(out.contains(concat!(file!(), ":")), "{out}");
    }

    #[test]
    fn credentials_stay_out_of_events_and_their_spans() {
        let out = logged(Level::Debug, || {
            let _span = tracing::info_span!("connect", password = "PRIVATE span").entered();
            tracing::warn!("rtsp://PRIVATE:pass@camera/live");
            tracing::debug!("https://host/#join=room.PRIVATE");
            tracing::warn!("Authorization: Bearer PRIVATE");
            tracing::error!(detail = r#"{"password":"PRIVATE value"}"#);
            tracing::debug!("--mqtt-password=PRIVATE");
            tracing::info!("retrying http://camera/live");
        });
        assert!(!out.contains("PRIVATE"));
        assert!(out.contains("retrying http://camera/live"), "{out}");
    }

    #[test]
    fn a_dependency_logs_warnings_but_not_debug_even_at_debug() {
        let out = logged(Level::Debug, || {
            tracing::debug!("app-debug");
            tracing::debug!(target: "hyper_util::client", "dependency-debug");
            tracing::info!(target: "log", "dependency-info");
            tracing::warn!(target: "reqwest::connect", "dependency-warning");
        });
        assert!(out.contains("app-debug"), "{out}");
        assert!(out.contains("dependency-warning"), "{out}");
        assert!(!out.contains("dependency-debug"), "{out}");
        assert!(!out.contains("dependency-info"), "{out}");
    }

    /// Whether `$subscriber` enables an event of `$target` at `$level`, decided as the `tracing` macros do: by the
    /// interest it takes in the callsite and, when that depends on the event, by `enabled`. It asks the composed
    /// subscriber itself, not the process-wide callsite cache, which parallel tests (each with a subscriber of its
    /// own) would otherwise change under this test.
    macro_rules! enabled {
        ($subscriber:expr, $target:expr, $level:expr) => {{
            struct Probe;
            impl tracing::Callsite for Probe {
                fn set_interest(&self, _: tracing::subscriber::Interest) {}
                fn metadata(&self) -> &tracing::Metadata<'_> {
                    &META
                }
            }
            static PROBE: Probe = Probe;
            static META: tracing::Metadata<'static> = tracing_core::metadata! {
                name: "probe",
                target: $target,
                level: $level,
                fields: &[],
                callsite: &PROBE,
                kind: tracing_core::metadata::Kind::EVENT
            };
            let interest = tracing::Subscriber::register_callsite(&$subscriber, &META);
            !interest.is_never()
                && (interest.is_always() || tracing::Subscriber::enabled(&$subscriber, &META))
        }};
    }

    /// With the console only, with a log file, and with a log file that cannot be opened, a caller's layer that
    /// wants one target's warnings must not make any other warning or debug callsite enabled at the error level.
    #[test]
    fn an_extra_layer_enables_only_its_own_callsites_whatever_the_files() {
        use tracing::Level as L;
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("a file");
        std::fs::write(&blocker, "").unwrap();
        let cases = [
            (None, false),
            (Some(dir.path().join("log.txt")), false),
            (Some(blocker.join("log.txt")), true),
        ];
        for (file, fails) in cases {
            let extra = tracing_subscriber::fmt::layer()
                .with_writer(std::io::sink)
                .with_filter(
                    tracing_subscriber::filter::filter_fn(|meta| {
                        meta.target() == "retina::client" && *meta.level() == L::WARN
                    })
                    .with_max_level_hint(LevelFilter::WARN),
                );
            let (layers, failure) = layers(Level::Error, file.as_deref(), extra);
            assert_eq!(failure.is_some(), fails, "{file:?}");
            let subscriber = tracing_subscriber::registry().with(layers);
            assert_eq!(
                tracing::Subscriber::max_level_hint(&subscriber),
                Some(LevelFilter::WARN)
            );
            assert!(!enabled!(subscriber, "logging", L::WARN), "{file:?}");
            assert!(!enabled!(subscriber, "logging", L::DEBUG), "{file:?}");
            assert!(!enabled!(subscriber, "reqwest", L::WARN), "{file:?}");
            assert!(enabled!(subscriber, "logging", L::ERROR), "{file:?}");
            assert!(enabled!(subscriber, "retina::client", L::WARN), "{file:?}");
        }
    }

    /// A record of retina, whether it arrives through the `log` bridge (as retina's own do) or from `tracing`, reaches
    /// the caller's layer and neither sink, at every level, and records of anything else still arrive.
    #[test]
    fn retinas_records_reach_the_callers_layer_and_no_sink() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tracing_log::log;
        use tracing_subscriber::filter::filter_fn;

        struct Count(Arc<AtomicUsize>);
        impl<S: tracing::Subscriber> Layer<S> for Count {
            fn on_event(
                &self,
                _: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        const SECRET: &str =
            "DESCRIBE response at rtsp://root:URLPASS@cam/s;a=PATHSECRET?token=QUERYSECRET";
        for level in [Level::Debug, Level::Info, Level::Warning, Level::Error] {
            for sink in [level.targets()] {
                for target in ["retina::client", "retina::codec::h264", "retina"] {
                    for tracing_level in [
                        tracing::Level::WARN,
                        tracing::Level::ERROR,
                        tracing::Level::INFO,
                    ] {
                        assert!(
                            !sink.would_enable(target, &tracing_level),
                            "{level:?} {target} {tracing_level}"
                        );
                    }
                }
                assert!(sink.would_enable("logging", &tracing::Level::ERROR));
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("log.txt");
        let seen = Arc::new(AtomicUsize::new(0));
        let extra = Count(seen.clone()).with_filter(
            filter_fn(|meta| {
                *meta.level() == tracing::Level::WARN && meta.target().starts_with("retina::client")
            })
            .with_max_level_hint(LevelFilter::WARN),
        );
        let (layers, failure) = layers(Level::Debug, Some(&file), extra);
        assert!(failure.is_none());
        let subscriber = tracing_subscriber::registry().with(layers);
        tracing::subscriber::with_default(subscriber, || {
            // The `log` bridge's own logger, called directly: it needs no global logger.
            let bridged = |level, target: &str, text: &str| {
                log::Log::log(
                    &tracing_log::LogTracer::new(),
                    &log::Record::builder()
                        .level(level)
                        .target(target)
                        .args(format_args!("{text}"))
                        .build(),
                );
            };
            bridged(log::Level::Warn, "retina::client", SECRET);
            bridged(log::Level::Error, "retina::client", SECRET);
            bridged(log::Level::Debug, "retina::codec", SECRET);
            tracing::warn!(target: "retina::client", "{SECRET}");
            tracing::warn!("an app warning");
        });
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(written.contains("an app warning"), "{written}");
        for hidden in ["URLPASS", "PATHSECRET", "QUERYSECRET", "retina"] {
            assert!(!written.contains(hidden), "{hidden} in {written}");
        }
        // The caller's layer still sees what it asked for: the two warnings of retina's client.
        assert_eq!(seen.load(Ordering::SeqCst), 2);
    }
}
