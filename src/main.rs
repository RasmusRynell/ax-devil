//! Starts ax-devil as the command line says; see `cli.rs`.

mod cli;
mod paths;

use std::{process::ExitCode, time::Duration};

/// How long the runtime waits for blocking work, such as indexing a video, once everything else has stopped.
const RUNTIME_GRACE: Duration = Duration::from_secs(1);

fn main() -> ExitCode {
    if media::optional_openh264() {
        let module = cli::openh264::verified_module();
        // SAFETY: main is still single-threaded, before the runtime or any workers start.
        unsafe {
            match module {
                Some(path) => std::env::set_var("AX_DEVIL_OPENH264", path),
                None => std::env::remove_var("AX_DEVIL_OPENH264"),
            }
        }
    }
    match ax_devil::runtime::run(cli::run(), RUNTIME_GRACE) {
        Ok(code) => code,
        Err(error) => {
            // Logging starts inside `cli::run`, which never ran.
            #[allow(clippy::print_stderr)]
            {
                eprintln!("ax-devil: cannot start the runtime: {error}");
            }
            ExitCode::FAILURE
        }
    }
}
