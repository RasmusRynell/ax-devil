//! Image sequences: the numbered file names and the reader that hands the images to the codec as packets.
//!
//! FFmpeg's `image2` demuxer opens the first image to learn the codec and the picture size (see
//! [`crate::source::open`]), but it does not read the frames: it ends the stream at the first missing file, so a gap
//! would take every later frame with it, and its seek stops at the end it found when it opened. Reading the files
//! here makes every frame independent, every frame a keyframe, and seeking exact.

use crate::input::ImageSequenceInput;
use ffmpeg_next::Packet;
use foundation::{CancelToken, ImagePattern};
use std::path::PathBuf;

/// The images of a sequence, read in order as packets whose pts is the frame's sequence id.
pub(crate) struct ImageFiles {
    numbering: ImagePattern,
    start_number: u64,
    count: u64,
    next: u64,
}

impl ImageFiles {
    pub(crate) fn new(sequence: &ImageSequenceInput) -> Result<Self, String> {
        Ok(Self {
            numbering: ImagePattern::parse(&sequence.pattern)?,
            start_number: u64::from(sequence.start_number),
            count: sequence.frame_count,
            next: 0,
        })
    }

    /// The path of the image of frame `sequence_id`.
    pub(crate) fn path_of(&self, sequence_id: u64) -> PathBuf {
        self.numbering.path(self.start_number + sequence_id)
    }

    /// Makes `sequence_id` the next frame read.
    pub(crate) fn seek(&mut self, sequence_id: u64) {
        self.next = sequence_id;
    }

    /// Why frame `sequence_id`'s image cannot be read, when it cannot. Nothing is kept about the images skipped, so a
    /// long run of missing files costs no memory: the file is looked at again when the decoder asks.
    pub(crate) fn failure_of(&self, sequence_id: u64) -> Option<String> {
        let path = self.path_of(sequence_id);
        match std::fs::File::open(&path).and_then(|file| file.metadata()) {
            Ok(meta) if meta.len() == 0 => Some(format!("the image {} is empty", path.display())),
            Ok(_) => None,
            Err(error) => Some(format!(
                "the image {} cannot be read: {error}",
                path.display()
            )),
        }
    }

    /// The next image that can be read, as a packet; `None` after the last frame, or once `cancel` is cancelled. An
    /// image that cannot be read is skipped: its frame then never comes out of the codec.
    pub(crate) fn read(&mut self, cancel: &CancelToken) -> Option<Packet> {
        while self.next < self.count && !cancel.is_cancelled() {
            let sequence_id = self.next;
            self.next += 1;
            match std::fs::read(self.path_of(sequence_id)) {
                Ok(bytes) if !bytes.is_empty() => {
                    let mut packet = Packet::copy(&bytes);
                    let pts = i64::try_from(sequence_id).ok();
                    packet.set_pts(pts);
                    packet.set_dts(pts);
                    return Some(packet);
                }
                _ => {}
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_stops_reading_before_the_next_image() {
        let sequence = ImageSequenceInput {
            pattern: PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../fixtures/video/seq/%06d.jpg"),
            start_number: 1,
            frame_rate: foundation::FrameRate::parse("30").unwrap(),
            frame_count: 2,
        };
        let mut files = ImageFiles::new(&sequence).unwrap();
        let cancel = CancelToken::new();
        assert!(files.read(&cancel).is_some());
        cancel.cancel();
        assert!(files.read(&cancel).is_none());
        assert!(
            files.read(&CancelToken::new()).is_some(),
            "the second image is still available"
        );
    }
}
