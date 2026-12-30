//! Overlay order, edge coverage and group opacity through the real Electron render page on SwiftShader.

use crate::common;

use api_types::playback::{ExportFormatWire, ExportQualityWire};
use common::export_kit::{assert_near, can_export, decoded, read_png, scene, yuv_at};
use media::VideoInput;

/// Two persons at the time of frame 10 of the variable frame rate video (347 ms), as 32x24 pixel boxes on a 64x48
/// picture at x 8 and x 24, so they overlap from x 24 to 40.
fn two_boxes() -> String {
    let object = |id: u32, left: &str, right: &str| {
        format!(
            r#"<tt:Object ObjectId="{id}"><tt:Appearance><tt:Class><tt:Type Likelihood="0.9">person</tt:Type></tt:Class><tt:Shape><tt:BoundingBox left="{left}" top="0.5" right="{right}" bottom="-0.5" /></tt:Shape></tt:Appearance></tt:Object>"#
        )
    };
    format!(
        r#"<tt:Frame xmlns:tt="http://www.onvif.org/ver10/schema" UtcTime="1970-01-01T00:00:00.347Z">{}{}</tt:Frame>"#,
        object(1, "-0.75", "0.25"),
        object(2, "-0.25", "0.75")
    )
}
const SOLID_RED: &str = r##"{"schema":4,"name":"Solid","description":"Solid boxes","layers":[{"feature":"outlines","marks":[
    {"mark":"box","stroke":"#ff0000","width":"4px","fill":"#ff0000"}]}]}"##;

#[tokio::test]
async fn overlapping_marks_of_a_kept_sample_fade_as_one() {
    if !can_export() {
        return;
    }
    // The sample is at frame 10; frame 11 keeps it on screen at the lane's retained opacity of one half.
    let mut scene = scene(
        "vfr_h264.mkv",
        (64, 48),
        &[("lane.xml", &two_boxes())],
        &[SOLID_RED.to_owned()],
        true,
    )
    .await;
    let lossless = ExportFormatWire::Mp4 {
        quality: ExportQualityWire::Lossless,
    };
    let path = scene.export(10, 11, lossless, "kept.mp4").await;

    let (_, frames) = decoded(&VideoInput::File(path));
    let red = yuv_at(&frames[0], 16, 24);
    let picture = yuv_at(&frames[1], 4, 4);
    assert!(red[2] > picture[2] + 80, "fresh box is red: {red:?}");
    // On the flat grey source, blending halfway in RGB is also halfway in YCbCr, up to rounding.
    let halfway = std::array::from_fn(|i| (picture[i] + red[i]) / 2);
    for (x, region) in [(16, "left box"), (32, "overlap"), (48, "right box")] {
        assert_near(yuv_at(&frames[1], x, 24), halfway, 3, region);
    }
}

/// Each red polygon covers its cyan box, then a short cyan box covers the top of the polygon.
const SANDWICH: &str = r##"{"schema":4,"name":"Order","description":"Overlapping marks","layers":[{"marks":[
    {"mark":"box","min_size":"1px","fill":"#00ffff"},
    {"mark":"polygon","fill":"#ff0000"},
    {"mark":"box","min_size":"1px","pin":"top-left","h":"8px","fill":"#00ffff"}]}]}"##;

#[tokio::test]
async fn mixed_marks_keep_row_and_catalog_order_and_blend_slanted_edges() {
    if !can_export() {
        return;
    }
    // Oppositely wound triangles on either side of a rectangle. Their boxes overlap the rectangle.
    let polygon = |id: u8, corners: &[(f64, f64)]| {
        let points = corners
            .iter()
            .map(|&(x, y)| {
                let x = x / 32.0 - 1.0;
                let y = 1.0 - y / 24.0;
                format!(r#"<tt:Point x="{x}" y="{y}" />"#)
            })
            .collect::<String>();
        format!(
            r#"<tt:Object ObjectId="{id}"><tt:Appearance><tt:Class><tt:Type Likelihood="0.9">person</tt:Type></tt:Class><tt:Shape><tt:Polygon>{points}</tt:Polygon></tt:Shape></tt:Appearance></tt:Object>"#
        )
    };
    let xml = format!(
        r#"<tt:Frame xmlns:tt="http://www.onvif.org/ver10/schema" UtcTime="1970-01-01T00:00:00.347Z">{}{}{}{}{}</tt:Frame>"#,
        polygon(1, &[(4., 6.), (24., 6.), (4., 42.)]),
        polygon(2, &[(20., 6.), (44., 6.), (44., 42.), (20., 42.)]),
        polygon(3, &[(60., 6.), (40., 6.), (60., 42.)]),
        polygon(4, &[(16.25, 28.25), (16.75, 28.25), (16.25, 28.75)]),
        polygon(5, &[(16.75, 30.25), (17.25, 30.25), (16.75, 30.75)]),
    );
    let mut scene = scene(
        "vfr_h264.mkv",
        (64, 48),
        &[("lane.xml", &xml)],
        &[SANDWICH.to_owned()],
        false,
    )
    .await;
    let path = scene
        .export(10, 10, ExportFormatWire::Png, "polygon.png")
        .await;

    let (width, _, rows) = read_png(&path);
    let rgb = |x: usize, y: usize| {
        let at = (y * width as usize + x) * 4;
        [rows[at], rows[at + 1], rows[at + 2]].map(i32::from)
    };
    for x in [8, 32, 56] {
        assert_eq!(rgb(x, 24), [255, 0, 0], "polygon over box at {x}");
        assert_eq!(rgb(x, 10), [0, 255, 255], "box over polygon at {x}");
    }
    assert_eq!(rgb(22, 24), [255, 0, 0], "middle row covers the left box");
    assert_eq!(rgb(42, 24), [0, 255, 255], "right row covers the rectangle");
    // At y=24.5 the slanted edges cross x=13.72 and x=50.28, covering 13/18 of each pixel.
    for x in [13, 50] {
        assert_near(rgb(x, 24), [184, 71, 71], 1, "slanted edge");
    }
    // A half-pixel wide and tall triangle covers 1/8 of a pixel. Shift it half a pixel right
    // and that same area splits 3:1 across the two pixels.
    assert_near(rgb(16, 28), [32, 223, 223], 1, "tiny triangle over cyan");
    assert_near(rgb(16, 30), [24, 231, 231], 1, "left of split");
    assert_near(rgb(17, 30), [8, 247, 247], 1, "right of split");
}
