//! Compressed packet probing and GOP demuxing for client-side WebCodecs decoding.
//!
//! When a container video stream uses a standard codec with a packet-level index (`ScanKind::Packet`), viewers
//! supporting WebCodecs can receive raw compressed GOP packets straight from the container without decoding or
//! JPEG-encoding on the server. Each packet carries its exact presentation `sequence_id` and `timestamp_us` from
//! the [`FrameIndex`], preserving frame-exact overlay matching.

use crate::ffi;
use crate::index::{FrameIndex, ScanKind};
use crate::source::{self, Opened};
use bytes::Bytes;
use ffmpeg_next::codec::Id;
use ffmpeg_next::{Error, Packet};
use foundation::{CancelToken, ErrorCode, Interrupt, UserError};
use std::path::{Path, PathBuf};

// A damaged or keyframe-sparse recording can describe one group spanning the whole video.
const MAX_GOP_PACKETS: usize = 4096;

/// Video codec families eligible for WebCodecs client-side decoding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodecFamily {
    /// H.264 / AVC in AVCC (length-prefixed) framing.
    H264,
    /// H.265 / HEVC in HVCC (length-prefixed) framing.
    Hevc,
    /// VP9.
    Vp9,
    /// AV1.
    Av1,
}

impl CodecFamily {
    /// Short identifier negotiated in `ClientMessage::Open.webcodecs`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
            Self::Vp9 => "vp9",
            Self::Av1 => "av1",
        }
    }
}

/// WebCodecs decoder configuration probed from a container video stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EncodedStreamInfo {
    /// Broad codec family used for capability negotiation.
    pub family: CodecFamily,
    /// RFC 6381 / WebCodecs codec string (for example `"avc1.64002a"`).
    pub codec: String,
    /// Codec-specific decoder configuration record (`avcC` / `hvcC`) when required by WebCodecs.
    pub description: Option<Vec<u8>>,
    /// Coded picture width in pixels.
    pub coded_width: u32,
    /// Coded picture height in pixels.
    pub coded_height: u32,
    /// Maximum B-frame reorder depth reported by the stream.
    pub has_b_frames: u8,
}

/// One compressed video packet in container decode order, tagged with its exact presentation identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EncodedPacket {
    /// Presentation-order frame index in the video's [`FrameIndex`].
    pub sequence_id: u64,
    /// Presentation time in microseconds on the video's timeline.
    pub timestamp_us: i64,
    /// Whether this packet is a random-access keyframe.
    pub keyframe: bool,
    /// Whether this packet is the final presentation frame of the video.
    pub last: bool,
    /// Raw compressed payload bytes as stored in the container.
    pub data: Bytes,
}

/// Probes WebCodecs-compatible codec configuration from `opened`, returning `None` for unsupported codecs or
/// streams lacking required configuration records (such as Annex B H.264 without AVCC extradata).
pub(crate) fn probe_encoded(opened: &Opened, width: u32, height: u32) -> Option<EncodedStreamInfo> {
    let params = ffi::stream_codec_params(&opened.input, opened.stream)?;
    if !params.is_8bit_420_or_unknown {
        // Clients probe 8-bit 4:2:0 WebCodecs profiles; fall back to server-side JPEG for 10-bit / 4:4:4 streams.
        return None;
    }
    let (family, codec, description) = match params.codec_id {
        Id::H264 => {
            // AVCDecoderConfigurationRecord starts with configurationVersion == 1 and 3 profile/compat/level bytes.
            if params.extradata.len() < 7 || params.extradata[0] != 1 {
                return None;
            }
            let codec = format!(
                "avc1.{:02x}{:02x}{:02x}",
                params.extradata[1], params.extradata[2], params.extradata[3]
            );
            (CodecFamily::H264, codec, Some(params.extradata))
        }
        Id::HEVC => {
            let codec = hevc_codec_string(&params.extradata)?;
            (CodecFamily::Hevc, codec, Some(params.extradata))
        }
        Id::VP9 => (CodecFamily::Vp9, "vp09.00.41.08".to_owned(), None),
        Id::AV1 => (CodecFamily::Av1, "av01.0.08M.08".to_owned(), None),
        _ => return None,
    };
    Some(EncodedStreamInfo {
        family,
        codec,
        description,
        coded_width: width,
        coded_height: height,
        has_b_frames: params.video_delay,
    })
}

/// Formats an ISO/IEC 14496-15 `HEVCDecoderConfigurationRecord` (`hvcC`) as a WebCodecs `hvc1.*` codec string.
fn hevc_codec_string(extradata: &[u8]) -> Option<String> {
    if extradata.len() < 23 || extradata[0] != 1 {
        return None;
    }
    let general = extradata[1];
    let profile_space = match (general >> 6) & 0x03 {
        0 => "",
        1 => "A",
        2 => "B",
        3 => "C",
        _ => return None,
    };
    let tier = if (general & 0x20) != 0 { 'H' } else { 'L' };
    let profile_idc = general & 0x1f;
    let compat_be = u32::from_be_bytes([extradata[2], extradata[3], extradata[4], extradata[5]]);
    // WebCodecs encodes general_profile_compatibility_flags with bit order reversed as lowercase hex.
    let compat = compat_be.reverse_bits();
    let level_idc = extradata[12];
    let mut constraints = Vec::new();
    let mut last_nonzero = 0;
    for (idx, &byte) in extradata[6..12].iter().enumerate() {
        if byte != 0 {
            last_nonzero = idx + 1;
        }
    }
    for &byte in &extradata[6..6 + last_nonzero] {
        constraints.push(format!("{byte:02x}"));
    }
    let mut out = format!("hvc1.{profile_space}{profile_idc}.{compat:x}.{tier}{level_idc}");
    for part in constraints {
        out.push('.');
        out.push_str(&part);
    }
    Some(out)
}

/// Reusable container packet reader for demuxing compressed GOPs without initializing a decoder.
pub struct PacketReader {
    path: PathBuf,
    opened: Opened,
}

impl PacketReader {
    /// Opens `path` for compressed packet reading without initializing any video decoder, validating that `path`
    /// still matches `index` and its video stream identity.
    pub fn open(
        path: &Path,
        index: &FrameIndex,
        cancel: &CancelToken,
    ) -> Result<Self, Interrupt<UserError>> {
        let input = crate::VideoInput::File(path.to_path_buf());
        if !index.describes(&input) {
            return Err(Interrupt::Failed(source::error(
                ErrorCode::FileChanged,
                "The video changed after it was indexed; open it again",
                path,
            )));
        }
        let opened = source::open(path, cancel)?;
        if opened.stream != index.stream() {
            return Err(Interrupt::Failed(source::error(
                ErrorCode::FileChanged,
                "The video's streams changed after it was indexed",
                path,
            )));
        }
        Ok(Self {
            path: path.to_path_buf(),
            opened,
        })
    }

    /// Reads all compressed packets belonging to the GOP starting at `keyframe` in exact container decode order.
    ///
    /// Requires a packet-indexed video (`index.scan() == Some(ScanKind::Packet)`). Each returned packet carries
    /// its presentation `sequence_id` and `timestamp_us` from `index`. Open groups also include any
    /// prefix of the next group needed to decode their trailing B-frames. The packet count is bounded
    /// independently of `max_payload_bytes` so even an index full of tiny packets cannot force a huge allocation.
    pub fn read_gop(
        &mut self,
        index: &FrameIndex,
        keyframe: u64,
        mut max_payload_bytes: usize,
        cancel: &CancelToken,
    ) -> Result<Vec<EncodedPacket>, Interrupt<UserError>> {
        cancel.check()?;
        if index.scan() != Some(ScanKind::Packet) {
            return Err(Interrupt::Failed(source::error(
                ErrorCode::UnsupportedFormat,
                "Compressed packet streaming requires a packet-indexed video",
                &self.path,
            )));
        }
        let total_frames = index.timeline().len();
        let gop_end = index.keyframes().group_end(keyframe);
        let Some(seek_pts) = index.pts(keyframe) else {
            return Err(Interrupt::Failed(source::error(
                ErrorCode::DecodeFailed,
                format!("Keyframe {keyframe} has no timestamp in the index"),
                &self.path,
            )));
        };
        let too_large = || {
            Interrupt::Failed(source::error(
                ErrorCode::UnsupportedFormat,
                "The compressed video group is too large to stream",
                &self.path,
            ))
        };
        let expected = usize::try_from(gop_end - keyframe + 1).map_err(|_| too_large())?;
        if expected > MAX_GOP_PACKETS || expected > max_payload_bytes {
            return Err(too_large());
        }
        ffi::seek_to_pts(&mut self.opened.input, self.opened.stream, seek_pts).map_err(|e| {
            Interrupt::Failed(source::error(
                ErrorCode::DecodeFailed,
                format!("Seeking to keyframe {keyframe} failed: {e}"),
                &self.path,
            ))
        })?;

        let stream = self.opened.stream;
        let mut packets = Vec::with_capacity(expected);
        let mut in_gop = 0usize;
        let mut past_end = 0usize;
        loop {
            cancel.check()?;
            let mut pkt = Packet::empty();
            match pkt.read(&mut self.opened.input) {
                Ok(()) => {}
                Err(Error::Eof) => break,
                Err(e) => {
                    cancel.check()?;
                    return Err(Interrupt::Failed(source::error(
                        ErrorCode::DecodeFailed,
                        format!("Reading video packet failed: {e}"),
                        &self.path,
                    )));
                }
            }
            if pkt.stream() != stream || ffi::is_discard(&pkt) {
                continue;
            }
            let Some(pts) = pkt.pts() else {
                continue;
            };
            let Some(sequence_id) = index.sequence_id(pts, keyframe) else {
                continue;
            };
            if sequence_id < keyframe {
                continue;
            }
            if packets.is_empty() && (sequence_id != keyframe || !pkt.is_key()) {
                break;
            }
            let is_past_end = sequence_id > gop_end;
            if is_past_end {
                if past_end >= 16 {
                    break;
                }
                past_end += 1;
            }
            let Some(data) = pkt.data().filter(|data| !data.is_empty()) else {
                break;
            };
            let Some(time) = index.timeline().time(sequence_id) else {
                break;
            };
            if packets.len() >= MAX_GOP_PACKETS {
                return Err(too_large());
            }
            max_payload_bytes = max_payload_bytes
                .checked_sub(data.len())
                .ok_or_else(too_large)?;
            packets.push(EncodedPacket {
                sequence_id,
                timestamp_us: time.as_us(),
                keyframe: pkt.is_key(),
                last: sequence_id + 1 == total_frames,
                data: Bytes::copy_from_slice(data),
            });
            if !is_past_end {
                in_gop += 1;
                if in_gop >= expected {
                    break;
                }
            }
        }
        if in_gop != expected {
            return Err(Interrupt::Failed(source::error(
                ErrorCode::DecodeFailed,
                format!("Could not read all compressed frames from keyframe {keyframe}"),
                &self.path,
            )));
        }
        Ok(packets)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::VideoInput;
    use std::collections::BTreeSet;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures/video")
            .join(name)
    }

    #[test]
    fn probes_h264_avcc_and_reads_every_bframe_gop_exactly() {
        let path = fixture("cfr_h264_gop10_bf2.mp4");
        let cancel = CancelToken::new();
        let index =
            FrameIndex::load_or_build(&VideoInput::File(path.clone()), None, &cancel, &mut |_| {})
                .unwrap();
        let encoded = index.info().encoded.as_ref().expect("h264 avcc detected");
        assert_eq!(encoded.family, CodecFamily::H264);
        assert!(encoded.codec.starts_with("avc1."), "{}", encoded.codec);
        assert!(encoded.description.as_ref().is_some_and(|d| d.len() >= 7));
        assert!(encoded.has_b_frames >= 1);

        let mut reader = PacketReader::open(&path, &index, &cancel).unwrap();
        let mut seen = BTreeSet::new();
        for &kf in index.keyframes().as_slice() {
            let packets = reader.read_gop(&index, kf, 1 << 20, &cancel).unwrap();
            let gop_end = index.keyframes().group_end(kf);
            assert_eq!(packets.len() as u64, gop_end - kf + 1);
            assert!(packets[0].keyframe);
            assert_eq!(packets[0].sequence_id, kf);
            if kf == 0 {
                let bytes = packets.iter().map(|pkt| pkt.data.len()).sum::<usize>();
                assert!(reader.read_gop(&index, kf, bytes - 1, &cancel).is_err());
                assert_eq!(
                    reader.read_gop(&index, kf, bytes, &cancel).unwrap(),
                    packets
                );
            }
            for pkt in &packets {
                assert!(!pkt.data.is_empty());
                assert!(seen.insert(pkt.sequence_id));
                assert_eq!(pkt.last, pkt.sequence_id + 1 == index.timeline().len());
            }
        }
        assert_eq!(seen.len() as u64, index.timeline().len());
    }
}
