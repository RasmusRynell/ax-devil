//! Pictures to files: an MP4 keeps the time of every frame, and a still keeps every pixel.

use crate::common;

use common::{index_of, index_of_input, open, open_input, read_all};
use foundation::{FrameRate, UserError, VideoFrame};
use media::{EncodeFormat, Encoder, ImageSequenceInput, Picture, Quality, VideoInput};

const WIDTH: u32 = 192;
const HEIGHT: u32 = 128;
const Y_STRIDE: usize = WIDTH as usize + 8;
const C_STRIDE: usize = WIDTH as usize / 2 + 4;

/// (start, duration) in microseconds of five pictures at a changing rate, one of them 400 ms long.
const TIMES: [(i64, i64); 5] = [
    (0, 33_333),
    (33_333, 66_667),
    (100_000, 33_333),
    (133_333, 400_000),
    (533_333, 16_667),
];

/// Writes a flat picture with a distinct value in each plane. A stride error would copy black padding.
fn write_flat(encoder: &mut Encoder, n: u8, start: i64, duration: i64) -> Result<(), UserError> {
    let plane = |value, width, height, stride| {
        let mut row = vec![0; stride];
        row[..width].fill(value);
        row.repeat(height)
    };
    let (width, height) = (WIDTH as usize, HEIGHT as usize);
    let picture = Picture::I420 {
        y: &plane(40 + 40 * n, width, height, Y_STRIDE),
        u: &plane(100 + n, width / 2, height / 2, C_STRIDE),
        v: &plane(200 - n, width / 2, height / 2, C_STRIDE),
        y_stride: Y_STRIDE,
        c_stride: C_STRIDE,
    };
    encoder.write(picture, start, duration)
}

fn round_trip(quality: Quality, write: impl FnOnce(&mut Encoder)) -> Vec<VideoFrame> {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("out.mp4");
    let mut encoder =
        Encoder::create(&path, EncodeFormat::Mp4 { quality }, WIDTH, HEIGHT, None).unwrap();
    write(&mut encoder);
    encoder.finish().unwrap();
    let index = index_of(&path);
    assert_eq!((index.info().width, index.info().height), (WIDTH, HEIGHT));
    read_all(&mut open(&path, &index, 2))
        .into_iter()
        .map(Result::unwrap)
        .collect()
}

#[test]
fn an_mp4_of_every_quality_keeps_the_times_the_frames_were_given_and_their_pictures() {
    for quality in [
        Quality::Lossless,
        Quality::High,
        Quality::Balanced,
        Quality::Small,
    ] {
        let frames = round_trip(quality, |encoder| {
            for (n, (start, duration)) in TIMES.into_iter().enumerate() {
                write_flat(encoder, n as u8, start, duration).unwrap();
            }
        });
        assert_eq!(frames.len(), TIMES.len());
        for (n, frame) in frames.iter().enumerate() {
            let duration = frame.duration().expect("an MP4 sample duration");
            assert_eq!(
                (frame.id().timestamp.as_us(), duration.as_us()),
                TIMES[n],
                "{quality:?} frame {n}"
            );
            let n = n as u8;
            let expected = [40 + 40 * n, 100 + n, 200 - n];
            for (plane, want) in expected.into_iter().enumerate() {
                for sample in frame.plane(plane) {
                    assert!(
                        sample.abs_diff(want) <= 3,
                        "{quality:?} frame {n} plane {plane}: {sample} is not close to {want}"
                    );
                }
            }
        }
    }
}

#[test]
fn maximum_retains_more_picture_detail_than_small() {
    // Pan a fine texture for a second so bitrate control has to trade detail for size.
    let (width, height) = (WIDTH as usize, HEIGHT as usize);
    let chroma = vec![128; width * height / 4];
    let texture: Vec<Vec<u8>> = (0..30)
        .map(|t| {
            (0..width * height)
                .map(|i| (32 + (i % width + t) * (i / width + t) % 192) as u8)
                .collect()
        })
        .collect();
    let [maximum, small] = [Quality::Lossless, Quality::Small].map(|quality| {
        let frames = round_trip(quality, |encoder| {
            for (n, y) in texture.iter().enumerate() {
                let picture = Picture::I420 {
                    y,
                    u: &chroma,
                    v: &chroma,
                    y_stride: width,
                    c_stride: width / 2,
                };
                encoder.write(picture, n as i64 * 33_333, 33_333).unwrap();
            }
        });
        assert_eq!(frames.len(), texture.len());
        let mut error = 0u64;
        for (frame, source) in frames.iter().zip(&texture) {
            assert_eq!(frame.plane(0).len(), source.len());
            for (sample, original) in frame.plane(0).iter().zip(source) {
                error += u64::from(sample.abs_diff(*original));
            }
        }
        error
    });
    assert!(
        maximum < small,
        "total luma error: Maximum {maximum}, Small {small}"
    );
}

#[test]
fn a_png_still_has_the_pixels_it_was_given() {
    let folder = tempfile::tempdir().expect("a temporary folder");
    let path = folder.path().join("0.png");
    let (width, height, stride) = (6usize, 4usize, 6 * 4 + 8);
    let mut rows = vec![0u8; stride * height];
    for y in 0..height {
        for x in 0..width {
            let pixel = [
                (x * 40) as u8,
                (y * 60) as u8,
                (x * 10 + y) as u8,
                255 - (x + y) as u8,
            ];
            rows[y * stride + x * 4..][..4].copy_from_slice(&pixel);
        }
    }
    let mut encoder = Encoder::create(&path, EncodeFormat::Png, width as u32, height as u32, None)
        .expect("an encoder");
    encoder
        .write(
            Picture::Rgba {
                data: &rows,
                stride,
            },
            0,
            1,
        )
        .expect("a picture");
    encoder.finish().expect("a finished file");

    let input = VideoInput::ImageSequence(ImageSequenceInput {
        pattern: folder.path().join("%d.png"),
        start_number: 0,
        frame_rate: FrameRate::parse("1").expect("a rate"),
        frame_count: 1,
    });
    let index = index_of_input(&input);
    let mut decoder = open_input(&input, &index, 1);
    let frames = read_all(&mut decoder);
    assert_eq!(frames.len(), 1);
    let decoded = frames[0].as_ref().expect("a decoded picture");
    for y in 0..height {
        assert_eq!(
            decoded.plane(0)[y * width * 4..][..width * 4],
            rows[y * stride..][..width * 4],
            "row {y}"
        );
    }
}

#[test]
fn invalid_export_timing_explains_the_frame_and_cleans_up_the_partial_file() {
    for (pts, duration, reason) in [
        (0, 1_000, "Export frame timestamps must increase"),
        (1_000, 0, "Export frame duration must be positive"),
    ] {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("out.mp4");
        let mut encoder = Encoder::create(
            &path,
            EncodeFormat::Mp4 {
                quality: Quality::Balanced,
            },
            WIDTH,
            HEIGHT,
            None,
        )
        .unwrap();
        write_flat(&mut encoder, 0, 0, 1_000).unwrap();
        let error = write_flat(&mut encoder, 1, pts, duration).unwrap_err();
        assert!(error.reason.contains(reason), "{}", error.reason);
        assert!(error.reason.contains(&format!("timestamp {pts} µs")));
        drop(encoder);
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0);
    }
}
