//! Where an export may write: the checks before anything is created.

use std::{fs, io, path::Path};

use foundation::{ErrorCode, HostPath, ImagePattern, UserError};
use media::{EncodeFormat, VideoInput};
use same_file::Handle;

use crate::ExportSpec;

/// Refuses a destination that cannot be written, or that is something the export reads.
pub(crate) fn check(spec: &ExportSpec) -> Result<(), UserError> {
    let path = spec.destination.as_path();
    let refuse =
        |reason: &str| UserError::new(ErrorCode::InvalidPath, reason).at(HostPath::new(path));
    let (Some(name), Some(parent)) = (path.file_name(), path.parent()) else {
        return Err(refuse("The output must be a file path"));
    };
    if !path.is_absolute() {
        return Err(refuse("The output path must be absolute"));
    }
    let extension = match spec.format {
        EncodeFormat::Mp4 { .. } => "mp4",
        EncodeFormat::Png => "png",
    };
    if !Path::new(name)
        .extension()
        .is_some_and(|found| found.eq_ignore_ascii_case(extension))
    {
        return Err(refuse(&format!("The output must end in .{extension}")));
    }
    if !parent.is_dir() {
        return Err(refuse("The output's folder does not exist"));
    }
    let failed = |error| {
        refuse(&format!(
            "Cannot check the output against the inputs: {error}"
        ))
    };
    if file_type(path)
        .map_err(failed)?
        .is_some_and(|kind| !kind.is_file())
    {
        return Err(refuse("The output is not a file"));
    }
    let check_input = |result: io::Result<bool>| {
        if result.map_err(failed)? {
            return Err(refuse("The output would overwrite a file the export reads"));
        }
        Ok(())
    };
    check_input(match &spec.video {
        VideoInput::File(video) => same(video, path),
        VideoInput::ImageSequence(sequence) => in_sequence(&sequence.pattern, path),
    })?;
    for input in &spec.inputs {
        check_input(same(input, path))?;
    }
    Ok(())
}

/// Follow image symlinks, but never open a non-file for comparison: a pipe can wait for a writer.
fn file_type(path: &Path) -> io::Result<Option<fs::FileType>> {
    match fs::metadata(path) {
        Ok(metadata) => Ok(Some(metadata.file_type())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// The filesystem decides which existing names are aliases. Two absent names have no file identity
/// to compare, so reserve case variants in the same folder without creating a probe there.
fn same(a: &Path, b: &Path) -> io::Result<bool> {
    if a == b {
        return Ok(true);
    }
    match (file_type(a)?, file_type(b)?) {
        (Some(left), Some(right)) if left.is_file() && right.is_file() => {
            return same_file::is_same_file(a, b);
        }
        (None, None) => {}
        _ => return Ok(false),
    }
    let folded = |path: &Path| {
        path.file_name()
            .map(|name| name.to_string_lossy().to_uppercase())
    };
    // A missing image can be a dangling link. Creating any name along that chain fills the gap.
    // The metadata lookup above already followed the chain and rejected loops.
    let mut input = a.to_owned();
    loop {
        if folded(&input) == folded(b)
            && let (Some(left), Some(right)) = (input.parent(), b.parent())
            && left.is_dir()
            && same_file::is_same_file(left, right)?
        {
            return Ok(true);
        }
        if !input.is_symlink() {
            return Ok(false);
        }
        input.set_file_name(fs::read_link(&input)?);
    }
}

/// Reserve every numbered name in the folder, even beyond the declared sequence. An existing output
/// elsewhere may be a hard link or the target of an image symlink. Probe with the pattern's spelling
/// so the filesystem decides which names are aliases, including those with different case.
fn in_sequence(pattern: &Path, path: &Path) -> io::Result<bool> {
    let (Some(folder), Some(template), Some(name)) = (
        pattern.parent(),
        pattern.file_name(),
        path.file_name().and_then(|n| n.to_str()),
    ) else {
        return Err(io::Error::other("invalid image sequence or output path"));
    };
    let numbering = ImagePattern::parse(Path::new(template)).map_err(io::Error::other)?;
    if let Some(candidate) = numbering.candidate_path(name)
        && same(&folder.join(candidate), path)?
    {
        return Ok(true);
    }
    let output = match file_type(path)? {
        Some(kind) if kind.is_file() => Some(Handle::from_path(path)?),
        Some(_) => return Ok(false),
        None => None,
    };
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        // Only a link can point to an absent output outside the numbered names checked above.
        if output.is_none() && !entry.file_type()?.is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let Some(candidate) = name
            .to_str()
            .and_then(|name| numbering.candidate_path(name))
        else {
            continue;
        };
        let image = folder.join(candidate);
        let aliases = match &output {
            Some(output) => {
                file_type(&image)?.is_some_and(|kind| kind.is_file())
                    && Handle::from_path(image)? == *output
            }
            None => same(&image, path)?,
        };
        if aliases {
            return Ok(true);
        }
    }
    Ok(false)
}
