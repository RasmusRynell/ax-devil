//! The only module with `unsafe`: the few FFmpeg calls `ffmpeg-next` has no safe form of. Everything else in the
//! crate uses the safe items exported here.

use ffmpeg_next::color::{Range, Space};
use ffmpeg_next::ffi;
use ffmpeg_next::format::Pixel;
use ffmpeg_next::format::context::Input;
use ffmpeg_next::packet::Ref;
use ffmpeg_next::software::scaling::{Context, Flags};
use ffmpeg_next::{Error, Packet, decoder, frame};
use foundation::Matrix;

/// The time a decoded frame is matched to the index by: its own pts, else the decoder's best guess (a container that
/// stores only decode timestamps, such as ASF, leaves pts unset). The guess is not used when pts exists, because it
/// differs from a repeated pts.
pub(crate) fn frame_time(frame: &frame::Video) -> Option<i64> {
    frame.pts().or_else(|| frame.timestamp())
}

/// Whether the demuxer marked the packet as one that must not produce output (decode-only pre-roll).
pub(crate) fn is_discard(packet: &Packet) -> bool {
    // SAFETY: `as_ptr` points at the `AVPacket` that `packet` owns, which is initialised and outlives this read.
    let flags = unsafe { (*packet.as_ptr()).flags };
    flags & ffi::AV_PKT_FLAG_DISCARD != 0
}

/// Seeks `input` to the last keyframe at or before `pts`, a timestamp in the time base of `stream`.
pub(crate) fn seek_to_pts(input: &mut Input, stream: usize, pts: i64) -> Result<(), Error> {
    let Ok(stream) = i32::try_from(stream) else {
        return Err(Error::StreamNotFound);
    };
    // SAFETY: `input.as_mut_ptr()` is the open `AVFormatContext` that `input` owns and `&mut` makes this the only
    // use of it; `stream` is an index FFmpeg validates, returning an error for one that does not exist.
    let code =
        unsafe { ffi::av_seek_frame(input.as_mut_ptr(), stream, pts, ffi::AVSEEK_FLAG_BACKWARD) };
    if code < 0 {
        Err(Error::from(code))
    } else {
        Ok(())
    }
}

/// A swscale conversion between two pixel formats of one size, with the YUV matrix and ranges set explicitly.
pub(crate) struct Scaler {
    context: Context,
}

// SAFETY: a `Scaler` exclusively owns its `SwsContext`, which has no thread affinity or shared state, so moving it
// to another thread is sound as long as one thread uses it at a time, which `&mut self` on every use guarantees.
// (`Sync` is not implemented.)
unsafe impl Send for Scaler {}

impl Scaler {
    /// Converts `width` x `height` frames from `source` to `target`. YUV sources use `matrix`; `source_full` says
    /// whether their samples span the full range, which `target` keeps when it is YUV and sets when it is RGB.
    pub(crate) fn new(
        source: Pixel,
        target: Pixel,
        (width, height): (u32, u32),
        flags: Flags,
        matrix: Matrix,
        source_full: bool,
    ) -> Result<Self, Error> {
        let target_full = source_full || is_rgb(target);
        Self::resizing(
            (source, (width, height)),
            (target, (width, height)),
            flags,
            (matrix, matrix),
            (source_full, target_full),
        )
    }

    /// Converts frames of the `source` format and size to the `target` format and size. YUV sources use the first
    /// matrix and YUV targets the second; the two flags say whether the source's and the target's samples span the
    /// full range.
    pub(crate) fn resizing(
        (source, (width, height)): (Pixel, (u32, u32)),
        (target, (target_width, target_height)): (Pixel, (u32, u32)),
        flags: Flags,
        (source_matrix, target_matrix): (Matrix, Matrix),
        (source_full, target_full): (bool, bool),
    ) -> Result<Self, Error> {
        let mut context = Context::get(
            source,
            width,
            height,
            target,
            target_width,
            target_height,
            flags,
        )?;
        let standard = |matrix| match matrix {
            Matrix::Bt601 => ffi::SWS_CS_ITU601,
            Matrix::Bt709 => ffi::SWS_CS_ITU709,
        };
        let (source_full, target_full) = (i32::from(source_full), i32::from(target_full));
        // SAFETY: `context` is the valid `SwsContext` created above and `&mut` makes this the only use. The
        // coefficient tables come from `sws_getCoefficients`, which returns pointers to static data for any
        // standard. swscale returns an error and leaves the context unchanged when the source is RGB, where there
        // is no matrix to set, so the result is deliberately ignored.
        unsafe {
            ffi::sws_setColorspaceDetails(
                context.as_mut_ptr(),
                ffi::sws_getCoefficients(standard(source_matrix)),
                source_full,
                ffi::sws_getCoefficients(standard(target_matrix)),
                target_full,
                0,
                1 << 16,
                1 << 16,
            );
        }
        Ok(Self { context })
    }

    /// Converts `input` into `output`, allocating `output` when it is empty.
    pub(crate) fn run(
        &mut self,
        input: &frame::Video,
        output: &mut frame::Video,
    ) -> Result<(), Error> {
        self.context.run(input, output)
    }
}

/// Detaches a reusable picture if the codec still holds a reference to its previous contents.
pub(crate) fn make_writable(picture: &mut frame::Video) -> Result<(), Error> {
    // SAFETY: `picture` owns the initialized AVFrame and this exclusive borrow outlives the call.
    let code = unsafe { ffi::av_frame_make_writable(picture.as_mut_ptr()) };
    if code < 0 {
        return Err(Error::from(code));
    }
    Ok(())
}

/// MJPEG with QSCALE takes the quality from each input frame.
pub(crate) fn set_quality(picture: &mut frame::Video, quality: i32) {
    // SAFETY: `picture` owns the initialized AVFrame and is exclusively borrowed for this write.
    unsafe { (*picture.as_mut_ptr()).quality = quality };
}

/// Whether swscale treats `format` as RGB, which has no YUV range.
fn is_rgb(format: Pixel) -> bool {
    format == Pixel::RGBA
}

/// Raw codec metadata read from a video stream's `AVCodecParameters`.
pub(crate) struct StreamCodecParams {
    pub(crate) codec_id: ffmpeg_next::codec::Id,
    pub(crate) extradata: Vec<u8>,
    pub(crate) video_delay: u8,
    /// True when the container reports an 8-bit 4:2:0 pixel format (or leaves format unspecified).
    pub(crate) is_8bit_420_or_unknown: bool,
}

/// Reads the codec id, extradata bytes, pixel-format compatibility, and reorder delay of `stream` in `input`.
pub(crate) fn stream_codec_params(input: &Input, stream: usize) -> Option<StreamCodecParams> {
    let stream = input.stream(stream)?;
    let params = stream.parameters();
    let codec_id = params.id();
    // SAFETY: `params.as_ptr()` points to the valid `AVCodecParameters` owned by `params` for the duration of this
    // call. When `extradata` is non-null and `extradata_size > 0`, FFmpeg guarantees `extradata_size` readable bytes.
    let (extradata, video_delay, format) = unsafe {
        let raw = params.as_ptr();
        let data = if !(*raw).extradata.is_null() && (*raw).extradata_size > 0 {
            std::slice::from_raw_parts((*raw).extradata, (*raw).extradata_size as usize).to_vec()
        } else {
            Vec::new()
        };
        let delay = u8::try_from((*raw).video_delay.clamp(0, 16)).unwrap_or(0);
        (data, delay, (*raw).format)
    };
    let is_8bit_420_or_unknown = matches!(
        format,
        f if f == ffi::AVPixelFormat::AV_PIX_FMT_NONE as i32
            || f == ffi::AVPixelFormat::AV_PIX_FMT_YUV420P as i32
            || f == ffi::AVPixelFormat::AV_PIX_FMT_YUVJ420P as i32
            || f == ffi::AVPixelFormat::AV_PIX_FMT_NV12 as i32
    );
    Some(StreamCodecParams {
        codec_id,
        extradata,
        video_delay,
        is_8bit_420_or_unknown,
    })
}

/// Tells the demuxer to discard packets of every stream other than `keep`, avoiding I/O and allocation for unused
/// audio, subtitle, or metadata tracks.
pub(crate) fn discard_other_streams(input: &mut Input, keep: usize) {
    // SAFETY: `input.as_mut_ptr()` points to the open `AVFormatContext` owned by `input` and `&mut` guarantees
    // exclusive access. `nb_streams` bounds `streams` and every stream entry in `0..nb_streams` is valid.
    unsafe {
        let ctx = input.as_mut_ptr();
        let count = (*ctx).nb_streams as usize;
        if (*ctx).streams.is_null() {
            return;
        }
        for index in 0..count {
            if index != keep {
                let stream = *(*ctx).streams.add(index);
                if !stream.is_null() {
                    (*stream).discard = ffi::AVDiscard::AVDISCARD_ALL;
                }
            }
        }
    }
}

/// Video stream properties directly from `AVCodecParameters` when populated and backed by a known decoder, avoiding
/// opening a throwaway codec context during `probe`.
pub(crate) fn stream_video_probe(
    input: &Input,
    stream: usize,
) -> Option<(u32, u32, Pixel, Space, Range)> {
    let stream = input.stream(stream)?;
    let params = stream.parameters();
    decoder::find(params.id())?;
    // SAFETY: `params.as_ptr()` points to the initialized `AVCodecParameters` owned by `params` for this call.
    let (width, height, raw_format, raw_space, raw_range) = unsafe {
        let raw = params.as_ptr();
        (
            (*raw).width,
            (*raw).height,
            (*raw).format,
            (*raw).color_space,
            (*raw).color_range,
        )
    };
    let width = u32::try_from(width).ok().filter(|&w| w > 0)?;
    let height = u32::try_from(height).ok().filter(|&h| h > 0)?;
    if raw_format == ffi::AVPixelFormat::AV_PIX_FMT_NONE as i32 {
        return None;
    }
    // SAFETY: `AVCodecParameters::format` for a video stream holds an `AVPixelFormat` discriminant.
    let format = Pixel::from(unsafe { std::mem::transmute::<i32, ffi::AVPixelFormat>(raw_format) });
    if format == Pixel::None {
        return None;
    }
    Some((
        width,
        height,
        format,
        Space::from(raw_space),
        Range::from(raw_range),
    ))
}
