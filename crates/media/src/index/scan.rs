//! Building an index from a file: the packet scan, and the decode scan it falls back to.

use crate::ScanKind;
use crate::ffi;
use crate::source::{self, Opened};
use ffmpeg_next::frame::Video;
use ffmpeg_next::{Error, Packet};
use foundation::{CancelToken, ErrorCode, Interrupt, UserError};
use std::path::Path;
use tracing::debug;

/// What a scan found about the frames of a video.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Scanned {
    /// Presentation-ordered pts of every frame.
    pub(super) pts: Vec<i64>,
    pub(super) estimated_tail: u64,
    /// The sequence ids of the keyframes.
    pub(super) keyframes: Vec<u64>,
    /// The container's duration of the last frame in ticks; 0 when it gave none, as the decode scan never does.
    pub(super) last_duration: i64,
}

/// Scans `path` by its packets, or by decoding when the packets cannot give every frame its own timestamp.
pub(super) fn build(
    opened: &mut Opened,
    path: &Path,
    file_size: u64,
    cancel: &CancelToken,
    progress: &mut dyn FnMut(f32),
) -> Result<(ScanKind, Scanned), Interrupt<UserError>> {
    let start = std::time::Instant::now();
    progress(0.0);
    if let Some(scanned) = packet_scan(opened, path, file_size, cancel, progress)? {
        debug!(elapsed = ?start.elapsed(), frames = scanned.pts.len(), "indexed video by packet");
        return Ok((ScanKind::Packet, scanned));
    }
    debug!(path = %path.display(), "packets lack unique timestamps; decoding to build the index");
    let mut again = source::open(path, cancel)?;
    progress(0.0);
    let scanned = decode_scan(&mut again, path, file_size, cancel, progress)?;
    debug!(elapsed = ?start.elapsed(), frames = scanned.pts.len(), "indexed video by decoding");
    Ok((ScanKind::Decode, scanned))
}

/// Orders the video packets, given as (pts, keyframe flag, duration) in file order, into presentation order. `None`
/// when a packet has no pts or two share one, so the packets alone cannot say which frame is which.
pub(super) fn order(mut packets: Vec<(Option<i64>, bool, i64)>) -> Option<Scanned> {
    let mut stamped = Vec::with_capacity(packets.len());
    for (pts, key, duration) in packets.drain(..) {
        stamped.push((pts?, key, duration));
    }
    stamped.sort_by_key(|(pts, _, _)| *pts);
    if stamped.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return None;
    }
    let keyframes = keyframes_of(stamped.iter().map(|(_, key, _)| *key));
    let last_duration = stamped
        .last()
        .map_or(0, |(_, _, duration)| (*duration).max(0));
    Some(Scanned {
        pts: stamped.into_iter().map(|(pts, _, _)| pts).collect(),
        estimated_tail: 0,
        keyframes,
        last_duration,
    })
}

/// Sequence ids of the flagged frames. Decoding always starts at the first frame, so it is a keyframe.
fn keyframes_of(flags: impl Iterator<Item = bool>) -> Vec<u64> {
    let mut keyframes: Vec<u64> = flags
        .enumerate()
        .filter_map(|(sequence_id, key)| key.then_some(sequence_id as u64))
        .collect();
    if keyframes.first() != Some(&0) {
        keyframes.insert(0, 0);
    }
    keyframes
}

/// Both scans must reach EOF. An interrupted or failed read would leave a partial index.
fn read_packets(
    path: &Path,
    file_size: u64,
    cancel: &CancelToken,
    progress: &mut dyn FnMut(f32),
    mut read: impl FnMut(&mut Packet) -> Result<(), Error>,
    mut visit: impl FnMut(&Packet),
) -> Result<(), Interrupt<UserError>> {
    let mut bytes = 0u64;
    let mut reported = 0.0;
    loop {
        cancel.check()?;
        let mut packet = Packet::empty();
        if let Err(error) = read(&mut packet) {
            cancel.check()?;
            return match error {
                Error::Eof => Ok(()),
                _ => Err(Interrupt::Failed(source::error(
                    ErrorCode::IndexingFailed,
                    format!("The video cannot be read to the end: {error}"),
                    path,
                ))),
            };
        }
        bytes = bytes.saturating_add(packet.size() as u64);
        let share = (bytes as f64 / file_size.max(1) as f64).min(1.0) as f32;
        if share - reported >= 0.01 {
            reported = share;
            progress(share);
        }
        visit(&packet);
    }
}

/// Reads every packet of the video stream. Packets the container marks as discarded are left out: they never
/// produce a frame.
pub(super) fn packet_scan(
    opened: &mut Opened,
    path: &Path,
    file_size: u64,
    cancel: &CancelToken,
    progress: &mut dyn FnMut(f32),
) -> Result<Option<Scanned>, Interrupt<UserError>> {
    let mut packets = Vec::new();
    read_packets(
        path,
        file_size,
        cancel,
        progress,
        |packet| packet.read(&mut opened.input),
        |packet| {
            if packet.stream() == opened.stream && !ffi::is_discard(packet) {
                packets.push((packet.pts(), packet.is_key(), packet.duration()));
            }
        },
    )?;
    Ok(order(packets))
}

/// Decodes the whole video and takes each frame's pts and keyframe flag from the decoder, in output order.
pub(super) fn decode_scan(
    opened: &mut Opened,
    path: &Path,
    file_size: u64,
    cancel: &CancelToken,
    progress: &mut dyn FnMut(f32),
) -> Result<Scanned, Interrupt<UserError>> {
    let mut decoder = source::open_decoder(opened, 0, path).map_err(Interrupt::Failed)?;
    debug!(
        threads = decoder.threading().count,
        "opened video index decoder"
    );
    let mut frames = Vec::new();
    let mut collect = |decoder: &mut ffmpeg_next::decoder::Video| {
        let mut frame = Video::empty();
        while decoder.receive_frame(&mut frame).is_ok() {
            frames.push((ffi::frame_time(&frame), frame.is_key()));
        }
    };
    read_packets(
        path,
        file_size,
        cancel,
        progress,
        |packet| packet.read(&mut opened.input),
        |packet| {
            // A packet the decoder rejects costs its frame; the frames that do decode are still indexed.
            if packet.stream() == opened.stream && decoder.send_packet(packet).is_ok() {
                collect(&mut decoder);
            }
        },
    )?;
    let _ = decoder.send_eof();
    collect(&mut decoder);
    decoded_frames(&frames).ok_or_else(|| {
        Interrupt::Failed(source::error(
            ErrorCode::IndexingFailed,
            "A frame of the video has no timestamp",
            path,
        ))
    })
}

/// ASF can run out of decode timestamps while draining delayed frames. Never seek to an
/// estimated timestamp: the decoder needs a preceding matched frame to identify these frames.
pub(super) fn decoded_frames(frames: &[(Option<i64>, bool)]) -> Option<Scanned> {
    let known = frames
        .iter()
        .rposition(|(pts, _)| pts.is_some())
        .map_or(0, |i| i + 1);
    let mut pts = frames[..known]
        .iter()
        .map(|(time, _)| *time)
        .collect::<Option<Vec<_>>>()?;
    let missing = frames.len() - known;
    if missing > 0 {
        let [.., previous, last] = pts.as_slice() else {
            return None;
        };
        let step = last.checked_sub(*previous).filter(|gap| *gap > 0)?;
        let mut time = *last;
        for _ in 0..missing {
            time = time.checked_add(step)?;
            pts.push(time);
        }
    }
    Some(Scanned {
        pts,
        estimated_tail: missing as u64,
        keyframes: keyframes_of(frames[..known].iter().map(|(_, key)| *key)),
        last_duration: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_read_error_after_good_packets_fails_the_scan() {
        let mut reads = [Ok(()), Err(Error::InvalidData)].into_iter();
        let result = read_packets(
            Path::new("damaged.mkv"),
            100,
            &CancelToken::new(),
            &mut |_| {},
            |_| reads.next().unwrap(),
            |_| {},
        );
        assert!(
            matches!(result, Err(Interrupt::Failed(error)) if error.code == ErrorCode::IndexingFailed)
        );
    }
}
