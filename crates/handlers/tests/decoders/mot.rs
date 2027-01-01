//! MOT decoder behavior through the public registry.

use std::ops::ControlFlow;

use foundation::{CancelToken, Interrupt, Warning};
use handler_api::{
    DecodeError, DecodeSummary, Header, Input, OnEqualKey, Record, SceneSink, Settings,
};
use scene::{Geometry, Scene, SceneTime, Score};
use serde_json::Value as Json;

use crate::common;

/// The options of a sequence of this image size in pixels.
fn options(width: u32, height: u32) -> Settings {
    Settings::from_iter([
        ("width".to_owned(), width.into()),
        ("height".to_owned(), height.into()),
    ])
}

fn decode_with(text: &str, options: &Settings) -> (Vec<Scene>, DecodeSummary) {
    let (scenes, result) = common::run(
        &*common::decoder("MOT_FILE"),
        text.as_bytes(),
        options,
        &CancelToken::new(),
    );
    (scenes, result.expect("valid MOT file"))
}

fn decode(text: &str) -> (Vec<Scene>, DecodeSummary) {
    decode_with(text, &options(1920, 1080))
}

fn warning_lines(reasons: &[String]) -> Vec<&str> {
    reasons
        .iter()
        .map(|reason| reason.split_once(':').unwrap().0)
        .collect()
}

fn near(actual: f64, expected: f64) {
    assert!((actual - expected).abs() < 1e-9, "{actual} != {expected}");
}

#[test]
fn rows_are_grouped_into_ascending_frames_and_unsupported_rows_skipped() {
    let text = "2,-1,100,100,50,50,0.9\n\
                1,-1,100,100,50,50,0.9,-1,-1,-1\n\
                1,1,100,100,50,50,0,1,0.8\n\
                0,0,0,0,0,0\n\
                not,a,valid,row\n\
                  \n\
                a,b\n\
                c,d\n";
    let (scenes, summary) = decode(text);

    let shape: Vec<_> = scenes
        .iter()
        .map(|scene| (scene.time().start(), scene.entities().len()))
        .collect();
    assert_eq!(shape, [(SceneTime::Frame(0), 2), (SceneTime::Frame(1), 1)]);
    let [warning] = summary.warnings.as_slice() else {
        panic!("expected one warning, got {:?}", summary.warnings);
    };
    assert_eq!(warning.problem, "Skipped 4 of 7 rows");
    assert!(warning.more_reasons);
    assert_eq!(
        warning_lines(&warning.reasons),
        ["line 4", "line 5", "line 7"]
    );
}

#[test]
fn rows_with_invalid_values_are_skipped() {
    let text = "0,1,0,0,10,10,1\n\
                1,1,0,0,-1,10,1\n\
                1,1,0,0,10,-1,1\n\
                1,1,x,0,10,10,1\n\
                1,1,0,0,10,10,nan\n\
                1,1,0,0,10,10,inf\n\
                1,1,1e999,0,10,10,1\n\
                1,1,0,0,10,10,1,1,0.5,-1,-1\n\
                1,1,0,0,10,10,1\n";
    let (scenes, summary) = decode(text);

    assert_eq!(scenes.len(), 1);
    assert_eq!(summary.warnings[0].problem, "Skipped 8 of 9 rows");
}

#[test]
fn boxes_are_normalized_by_the_image_size_options() {
    let text = "1,1,0,0,64,48,1,1,0.8\n1,2,32,24,64,48,0,7,0.25\n";
    for width in [640, 1280] {
        let (scenes, summary) = decode_with(text, &options(width, 480));
        assert!(summary.warnings.is_empty());
        let observation = &scenes[0].entity("2").unwrap().observations()[0];
        let Geometry::Box(bounds) = &observation.geometry else {
            panic!("MOT boxes are boxes");
        };
        let (left, top, right, bottom) =
            (bounds.left(), bounds.top(), bounds.right(), bounds.bottom());
        let width = f64::from(width);
        near(left, 32.0 / width);
        near(top, 24.0 / 480.0);
        near(right, 96.0 / width);
        near(bottom, 72.0 / 480.0);
        assert_eq!(observation.time, SceneTime::Frame(0).into());
    }
}

#[test]
fn the_image_size_is_a_required_option() {
    let decoder = common::decoder("MOT_FILE");
    let form = &decoder.spec().options;

    for missing in [
        Settings::new(),
        options(1920, 0),
        Settings::from_iter([("width".to_owned(), 640.into())]),
    ] {
        assert!(form.validate(&missing).is_err(), "{missing:?}");
    }
    assert!(form.validate(&options(640, 480)).is_ok());
}

fn box_coordinates(document: &mut Json) -> impl Iterator<Item = &mut Json> {
    document["scenes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .flat_map(|scene| scene["entities"].as_array_mut().unwrap())
        .flat_map(|entity| entity["observations"].as_array_mut().unwrap())
        .flat_map(|observation| observation["geometry"]["box"].as_array_mut().unwrap())
}

#[test]
fn ground_truth_and_detections_match_the_reference_scenes_and_skipped_lines() {
    for (input, reference, warnings) in [
        (
            include_str!("../../../../fixtures/oracle/mot/gt.txt"),
            include_str!("../../../../fixtures/oracle/mot/gt.scenes.json"),
            include_str!("../../../../fixtures/oracle/mot/gt.warning.json"),
        ),
        (
            include_str!("../../../../fixtures/oracle/mot/det.txt"),
            include_str!("../../../../fixtures/oracle/mot/det.scenes.json"),
            include_str!("../../../../fixtures/oracle/mot/det.warning.json"),
        ),
    ] {
        let (scenes, summary) = decode_with(input, &options(640, 480));
        let mut actual = scene::serial::to_json(&scenes);
        let mut expected: Json = serde_json::from_str(reference).unwrap();
        // Only box arithmetic may differ in the last bits. Compare everything else exactly.
        for (got, want) in box_coordinates(&mut actual).zip(box_coordinates(&mut expected)) {
            near(got.as_f64().unwrap(), want.as_f64().unwrap());
            *got = want.clone();
        }
        assert_eq!(actual["scenes"], expected["scenes"]);
        let [warning] = &summary.warnings[..] else {
            panic!("expected one skipped-row warning")
        };
        let expected: Json = serde_json::from_str(warnings).unwrap();
        let reasons: Vec<String> = serde_json::from_value(expected["reasons"].clone()).unwrap();
        assert_eq!(warning.problem, expected["problem"]);
        assert_eq!(warning.more_reasons, expected["more_reasons"]);
        assert_eq!(warning_lines(&warning.reasons), warning_lines(&reasons));
    }
}

#[test]
fn a_detection_keeps_its_negative_score() {
    let (scenes, _) = decode("1,-1,767.4,462.1,45.4,125.1,-0.5,-1,-1,-1\n");
    let class = &scenes[0].entities()[0].observations()[0].classifications[0];
    assert_eq!(class.score.map(Score::value), Some(-0.5));
}

#[test]
fn a_track_seen_twice_in_a_frame_is_one_entity() {
    let (scenes, _) = decode("3,5,0,0,10,10,0.5\n3,5,20,0,10,10,0.6\n3,6,0,0,10,10,0.5\n");

    assert_eq!(scenes[0].entities().len(), 2);
    assert_eq!(scenes[0].entity("5").unwrap().observations().len(), 2);
}

#[test]
fn every_class_id_can_be_hidden_by_exactly_one_filter() {
    for (class_id, expected) in [
        (1, "show_person"),
        (2, "show_person_on_vehicle"),
        (3, "show_car"),
        (4, "show_bicycle"),
        (5, "show_motorcycle"),
        (6, "show_vehicle"),
        (7, "show_static_person"),
        (8, "show_distractor"),
        (9, "show_occluder"),
        (10, "show_occluder_on_ground"),
        (11, "show_occluder_full"),
        (12, "show_reflection"),
        (13, "show_crowd"),
        (99, "show_unmapped"),
        (i64::MIN, "show_unmapped"),
    ] {
        let (scenes, summary) = decode(&format!("1,1,0,0,64,48,1,{class_id},1.0\n"));
        let class = &scenes[0].entities()[0].observations()[0].classifications[0].class_type;
        let hiding: Vec<_> = summary
            .filter
            .options
            .iter()
            .filter(|option| option.rule.matches([class.as_str()]))
            .map(|option| option.id.as_ref())
            .collect();
        assert_eq!(hiding, [expected], "class {class_id}");
    }
}

#[test]
fn cancellation_as_the_document_arrives_stops_decoding_before_output() {
    struct CancelOnRead<'a>(common::Memory<'a>);
    impl Input for CancelOnRead<'_> {
        fn next(
            &mut self,
            cancel: &CancelToken,
        ) -> Result<Option<Record<'_>>, Interrupt<DecodeError>> {
            let record = self.0.next(cancel)?;
            cancel.cancel();
            Ok(record)
        }
    }

    let text = format!("1,1,0,0,1,1,1\n{}", "2,1,0,0,1,1,1\n".repeat(5000));
    let (gave, result) = common::run_input(
        &*common::decoder("MOT_FILE"),
        &mut CancelOnRead(common::Memory(vec![(0, text.as_bytes())])),
        &options(1920, 1080),
        &CancelToken::new(),
    );
    assert!(matches!(result, Err(Interrupt::Cancelled)));
    assert!(gave.scenes.is_empty());
}

#[test]
fn a_sink_that_cannot_take_more_stops_the_decode() {
    struct Full(usize);
    impl SceneSink for Full {
        fn header(&mut self, _header: Header) {}
        fn sample(&mut self, _scene: Scene, _on_equal_key: OnEqualKey) -> ControlFlow<()> {
            self.0 += 1;
            ControlFlow::Break(())
        }
        fn skip(&mut self, _position: u64, _reason: String) {}
        fn warn(&mut self, _warning: Warning) {}
    }
    let decoder = common::decoder("MOT_FILE");
    let mut sink = Full(0);
    let bytes: &[u8] = b"1,1,0,0,1,1,1\n2,1,0,0,1,1,1\n3,1,0,0,1,1,1\n";
    let options = decoder
        .spec()
        .options
        .validate(&options(1920, 1080))
        .unwrap();

    let result = decoder.decode(
        &mut common::Memory(vec![(0, bytes)]),
        &options,
        &mut sink,
        &CancelToken::new(),
    );

    assert!(result.is_ok());
    assert_eq!(sink.0, 1);
}
