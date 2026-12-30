use std::path::{Path, PathBuf};

/// An image sequence's path with one decimal image number.
#[derive(Debug)]
pub struct ImagePattern {
    before: String,
    width: usize,
    after: String,
}

impl ImagePattern {
    /// Accepts `%d` or an explicitly zero-padded width such as `%06d` for playback.
    pub fn parse(pattern: &Path) -> Result<Self, &'static str> {
        Self::parse_width(pattern, false)
    }

    /// Derived lane identities also treat `%6d` as `%06d`.
    pub fn parse_with_implicit_zero(pattern: &Path) -> Result<Self, &'static str> {
        Self::parse_width(pattern, true)
    }

    fn parse_width(pattern: &Path, implicit_zero: bool) -> Result<Self, &'static str> {
        let text = pattern
            .to_str()
            .ok_or("the image pattern is not valid text")?;
        let (missing, malformed, repeated) = if implicit_zero {
            let invalid = "the image pattern must hold exactly one %d or %06d";
            ("the image pattern has no number in it", invalid, invalid)
        } else {
            (
                "the image pattern has no number in it, such as %06d",
                "the image pattern must hold %d or %06d for the number",
                "the image pattern has more than one number in it",
            )
        };
        let (before, rest) = text.split_once('%').ok_or(missing)?;
        let (padding, after) = rest
            .split_once('d')
            .filter(|(padding, _)| padding.bytes().all(|b| b.is_ascii_digit()))
            .ok_or(malformed)?;
        if after.contains('%') {
            return Err(repeated);
        }
        let width = match padding {
            "" => 0,
            _ if implicit_zero || padding.starts_with('0') => padding
                .parse()
                .map_err(|_| "the image pattern's padding is too wide")?,
            _ => return Err("the image pattern must pad with zeros, as in %06d"),
        };
        Ok(Self {
            before: before.to_owned(),
            width,
            after: after.to_owned(),
        })
    }

    /// The path of the image numbered `number`.
    pub fn path(&self, number: u64) -> PathBuf {
        let Self {
            before,
            width,
            after,
        } = self;
        PathBuf::from(format!("{before}{number:0width$}{after}"))
    }

    /// A possible sequence name in the pattern's spelling, keeping the digits and padding of `name`.
    /// A filesystem may change the case or Unicode representation of the literals, so use only the
    /// digits to find a candidate. The caller must check that the names actually refer to one file.
    pub fn candidate_path(&self, name: &str) -> Option<PathBuf> {
        let count = |text: &str| text.bytes().filter(u8::is_ascii_digit).count();
        let digits: String = name.chars().filter(char::is_ascii_digit).collect();
        let end = digits.len().checked_sub(count(&self.after))?;
        let number = digits.get(count(&self.before)..end)?;
        (!number.is_empty())
            .then(|| PathBuf::from(format!("{}{number}{}", self.before, self.after)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_paths_require_one_number_and_explicit_zero_padding_for_playback() {
        let padded = ImagePattern::parse("/data/seq/img1/%06d.jpg".as_ref()).unwrap();
        assert_eq!(padded.path(7), Path::new("/data/seq/img1/000007.jpg"));
        let plain = ImagePattern::parse("frame_%d.png".as_ref()).unwrap();
        assert_eq!(plain.path(12), Path::new("frame_12.png"));
        for bad in ["img.jpg", "%s.jpg", "%6d.jpg", "%d_%d.jpg", "100%.jpg"] {
            assert!(ImagePattern::parse(bad.as_ref()).is_err(), "{bad}");
        }
    }
}
