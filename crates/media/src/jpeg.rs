//! Pictures as JPEGs, shrunk to a long side of at most an edge: a video's first picture as a thumbnail, and a decoded
//! frame for a viewer on another machine, where its planes would not fit through the network.

use crate::encoder::{coded, copy_plane, fail};
use crate::ffi::{Scaler, make_writable, set_quality};
use ffmpeg_next::codec::{self, Flags};
use ffmpeg_next::color::Range;
use ffmpeg_next::format::Pixel;
use ffmpeg_next::software::scaling::Flags as ScaleFlags;
use ffmpeg_next::{Error, Packet, Rational, encoder, ffi, frame};
use foundation::{Matrix, PixelFormat, UserError, VideoFrame};
use std::cell::RefCell;

/// The JPEG quantiser scale for thumbnails and snapshots: 4 gives about the size and look of libjpeg quality 85.
const JPEG_QSCALE: i32 = 4;

/// The JPEG quantiser scale for remote playback frames: 6 (~quality 75) cuts frame bytes ~35–45% while keeping
/// sharp edges for inspecting overlays.
const STREAM_QSCALE: i32 = 6;

/// A picture as a JPEG.
#[derive(Clone, Debug)]
pub struct Jpeg {
    /// The encoded JPEG.
    pub bytes: Vec<u8>,
    /// Width of the picture in pixels.
    pub width: u32,
    /// Height of the picture in pixels.
    pub height: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct PipelineKey {
    pixel: Pixel,
    src_size: (u32, u32),
    matrix: Matrix,
    full_range: bool,
    dst_size: (u32, u32),
    qscale: i32,
}

/// Reusable swscale + MJPEG encoder state kept per worker thread so streaming frames avoid recreating FFmpeg
/// contexts and reallocating picture buffers on every frame.
struct Pipeline {
    key: PipelineKey,
    src: frame::Video,
    scaling: Option<(Scaler, frame::Video)>,
    encoder: encoder::Video,
    packet: Packet,
    next_pts: i64,
}

impl Pipeline {
    fn open(key: PipelineKey) -> Result<Self, UserError> {
        let passthrough = key.pixel == Pixel::YUV420P
            && key.matrix == Matrix::Bt601
            && key.full_range
            && key.src_size == key.dst_size;
        // swscale may read beyond the final row. Keep FFmpeg's aligned, padded buffers for both paths.
        let pixel = if passthrough {
            Pixel::YUVJ420P
        } else {
            key.pixel
        };
        let src = frame::Video::new(pixel, key.src_size.0, key.src_size.1);
        let scaling = if passthrough {
            None
        } else {
            let flags = if key.src_size == key.dst_size {
                ScaleFlags::FAST_BILINEAR
            } else {
                ScaleFlags::AREA
            };
            let scaler = Scaler::resizing(
                (key.pixel, key.src_size),
                (Pixel::YUVJ420P, key.dst_size),
                flags,
                (key.matrix, Matrix::Bt601),
                (key.full_range, true),
            )
            .map_err(coded)?;
            let dst = frame::Video::new(Pixel::YUVJ420P, key.dst_size.0, key.dst_size.1);
            Some((scaler, dst))
        };
        let encoder = open_mjpeg(key.dst_size, key.qscale)?;
        Ok(Self {
            key,
            src,
            scaling,
            encoder,
            packet: Packet::empty(),
            next_pts: 0,
        })
    }

    fn encode_frame(&mut self, frame: &VideoFrame) -> Result<Vec<u8>, UserError> {
        let layout = frame.layout();
        let (planes, _) = crate::convert::plane_layout(layout.format, layout.width, layout.height)
            .ok_or_else(|| fail("the frame dimensions are too large"))?;
        make_writable(&mut self.src).map_err(coded)?;
        for (index, plane) in planes.iter().enumerate().filter(|(_, plane)| plane.len > 0) {
            copy_plane(
                &mut self.src,
                index,
                (frame.plane(index), layout.planes[index].stride as usize),
                (plane.stride, plane.len / plane.stride),
            )
            .map_err(|error| fail(format!("the frame does not match its layout: {error}")))?;
        }
        let picture = if let Some((scaler, dst)) = &mut self.scaling {
            make_writable(dst).map_err(coded)?;
            scaler.run(&self.src, dst).map_err(coded)?;
            dst
        } else {
            &mut self.src
        };
        set_quality(picture, self.key.qscale * ffi::FF_QP2LAMBDA);
        picture.set_pts(Some(self.next_pts));
        self.next_pts += 1;
        self.encoder.send_frame(picture).map_err(coded)?;
        self.encoder
            .receive_packet(&mut self.packet)
            .map_err(coded)?;
        Ok(self
            .packet
            .data()
            .ok_or_else(|| fail("the JPEG is empty"))?
            .to_vec())
    }
}

thread_local! {
    static PIPELINE: RefCell<Option<Pipeline>> = const { RefCell::new(None) };
}

fn open_mjpeg((width, height): (u32, u32), qscale: i32) -> Result<encoder::Video, UserError> {
    let codec =
        encoder::find(codec::Id::MJPEG).ok_or_else(|| fail("this FFmpeg has no JPEG encoder"))?;
    let mut video = codec::context::Context::new_with_codec(codec)
        .encoder()
        .video()
        .map_err(coded)?;
    video.set_width(width);
    video.set_height(height);
    video.set_format(Pixel::YUVJ420P);
    video.set_color_range(Range::JPEG);
    video.set_time_base(Rational(1, 1));
    video.set_flags(Flags::QSCALE);
    video.set_global_quality(qscale * ffi::FF_QP2LAMBDA);
    video.open_as(codec).map_err(coded)
}

fn encode_with_qscale(frame: &VideoFrame, edge: u32, qscale: i32) -> Result<Jpeg, UserError> {
    let layout = frame.layout();
    if layout.width == 0 || layout.height == 0 {
        return Err(fail("the frame is empty"));
    }
    let pixel = match layout.format {
        PixelFormat::I420 => Pixel::YUV420P,
        PixelFormat::Nv12 => Pixel::NV12,
        PixelFormat::Rgba => Pixel::RGBA,
    };
    let size = fitted((layout.width, layout.height), edge);
    let key = PipelineKey {
        pixel,
        src_size: (layout.width, layout.height),
        matrix: layout.color.matrix,
        full_range: layout.color.full_range,
        dst_size: size,
        qscale,
    };
    let bytes = PIPELINE.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.as_ref().is_none_or(|pipeline| pipeline.key != key) {
            *slot = Some(Pipeline::open(key)?);
        }
        // The branch above installed the pipeline or returned an error.
        let result = slot
            .as_mut()
            .expect("pipeline populated above")
            .encode_frame(frame);
        if result.is_err() {
            // Drop a broken encoder so the next frame opens a fresh one.
            *slot = None;
        }
        result
    })?;
    Ok(Jpeg {
        bytes,
        width: size.0,
        height: size.1,
    })
}

/// `frame` shrunk so its long side is at most `edge` (never enlarged, keeping the aspect ratio) and encoded as a JPEG.
pub fn frame_jpeg(frame: &VideoFrame, edge: u32) -> Result<Jpeg, UserError> {
    encode_with_qscale(frame, edge, JPEG_QSCALE)
}

/// `frame` shrunk so its long side is at most `edge` and encoded as a JPEG tuned for remote playback streaming.
pub fn frame_jpeg_stream(frame: &VideoFrame, edge: u32) -> Result<Jpeg, UserError> {
    encode_with_qscale(frame, edge, STREAM_QSCALE)
}

/// `size` shrunk so its long side is at most `edge`, in proportion and at least one pixel per side.
pub fn fitted((width, height): (u32, u32), edge: u32) -> (u32, u32) {
    let long = width.max(height);
    if long <= edge {
        return (width, height);
    }
    let shrink = |side: u32| {
        let scaled = (u64::from(side) * u64::from(edge) + u64::from(long) / 2) / u64::from(long);
        u32::try_from(scaled).unwrap_or(side).max(1)
    };
    (shrink(width), shrink(height))
}

/// `picture`, whose YUV samples follow `matrix` and span the full range when `full_range` says so, scaled by area to
/// `size` as full-range BT.601 YUV 4:2:0, which is what JPEG holds and viewers assume.
pub(crate) fn shrink(
    picture: &frame::Video,
    (matrix, full_range): (Matrix, bool),
    size: (u32, u32),
) -> Result<frame::Video, Error> {
    let mut scaler = Scaler::resizing(
        (picture.format(), (picture.width(), picture.height())),
        (Pixel::YUVJ420P, size),
        ScaleFlags::AREA,
        (matrix, Matrix::Bt601),
        (full_range, true),
    )?;
    let mut small = frame::Video::empty();
    scaler.run(picture, &mut small)?;
    small.set_pts(Some(0));
    Ok(small)
}

/// `picture`, full-range YUV 4:2:0, as a JPEG.
pub(crate) fn encode(picture: &frame::Video) -> Result<Vec<u8>, UserError> {
    let mut video = open_mjpeg((picture.width(), picture.height()), JPEG_QSCALE)?;
    video.send_frame(picture).map_err(coded)?;
    video.send_eof().map_err(coded)?;
    let mut packet = Packet::empty();
    video.receive_packet(&mut packet).map_err(coded)?;
    Ok(packet
        .data()
        .ok_or_else(|| fail("the JPEG is empty"))?
        .to_vec())
}
