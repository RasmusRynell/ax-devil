//! Optional MP4 encoder. Only an explicit local command contacts Cisco, never an export or a remote request.

use crate::paths;
use clap::ValueEnum;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::PathBuf,
    process::{Command, ExitCode, Stdio},
};

pub(super) const CREDIT: &str = "OpenH264 Video Codec provided by Cisco Systems, Inc.";
const TERMS: &str = "https://www.openh264.org/BINARY_LICENSE.txt";
const MODULE: (&str, &str, &str) = if cfg!(windows) {
    (
        "openh264-2.7.0-win64.dll",
        "7073fda55e904ac515f787d9728c4bcf9965ec7c91c9f84eae3f260ef9b9b37c",
        "0ef5e7f3b38753b15c13afa0418d4d7805fa228e6adfd3e425bbf758cff1c288",
    )
} else {
    (
        "libopenh264-2.7.0-linux64.8.so",
        "44ad0dd2c5af2bac84d26f89f2eb4e268708b8739323d15d33837f7221ce4980",
        "1522f873a482923c5ec018a4415e1866898197528828c50f90fd300c94620df3",
    )
};

#[derive(Clone, Copy, ValueEnum)]
pub(super) enum Action {
    Enable,
    Disable,
    Status,
}

fn installed() -> Result<PathBuf, String> {
    paths::data_folder(&|name| env::var_os(name)).map(|dir| dir.join("codecs").join(MODULE.0))
}

fn check(bytes: &[u8], expected: &str) -> io::Result<()> {
    if foundation::hex(&Sha256::digest(bytes)) != expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "OpenH264 SHA-256 mismatch",
        ));
    }
    Ok(())
}

fn verified() -> Result<Option<PathBuf>, String> {
    let file = installed()?;
    let input = match fs::File::open(&file) {
        Ok(input) => input,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let mut bytes = Vec::new();
    input
        .take(2_000_000)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    check(&bytes, MODULE.2).map_err(|e| e.to_string())?;
    Ok(Some(file))
}

pub(crate) fn verified_module() -> Option<PathBuf> {
    verified().unwrap_or_else(|error| {
        let _ = writeln!(io::stderr(), "MP4 export disabled: {error}");
        None
    })
}

fn enable() -> Result<(), Box<dyn std::error::Error>> {
    let path = installed()?;
    let response = Command::new("curl")
        .args([
            "-q",
            "-fsSL",
            "--proto",
            "=https",
            "--max-time",
            "45",
            "--max-filesize",
            "1000000",
        ])
        .arg(format!("https://ciscobinary.openh264.org/{}.bz2", MODULE.0))
        .stderr(Stdio::inherit())
        .output()
        .map_err(|error| format!("Cannot start curl to download OpenH264: {error}"))?;
    if !response.status.success() {
        return Err(format!("Cisco download failed: {}", response.status).into());
    }
    let archive = response.stdout;
    check(&archive, MODULE.1)?;
    let mut bytes = Vec::new();
    bzip2_rs::DecoderReader::new(archive.as_slice()).read_to_end(&mut bytes)?;
    check(&bytes, MODULE.2)?;
    let folder = path.parent().ok_or("Missing codec directory")?;
    fs::create_dir_all(folder)?;
    let mut file = tempfile::NamedTempFile::new_in(folder)?;
    file.write_all(&bytes)?;
    file.persist(path)?;
    Ok(())
}

fn apply(action: Action) -> Result<&'static str, Box<dyn std::error::Error>> {
    if !media::optional_openh264() {
        return Err(
            "This build uses its own FFmpeg encoders, not the optional Cisco module.".into(),
        );
    }
    match action {
        Action::Status => {
            return Ok(if verified()?.is_some() {
                "Enabled"
            } else {
                "Disabled"
            });
        }
        Action::Enable => enable()?,
        Action::Disable => {
            let path = installed()?;
            if path.try_exists()? {
                fs::remove_file(path)?;
            }
        }
    }
    Ok("Done. Restart the backend to apply the change.")
}

pub(super) fn run(action: Action) -> ExitCode {
    let _ = writeln!(io::stdout(), "{CREDIT}\n{TERMS}");
    match apply(action) {
        Ok(message) => {
            let _ = writeln!(io::stdout(), "{message}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            let _ = writeln!(io::stderr(), "OpenH264: {error}");
            ExitCode::FAILURE
        }
    }
}
