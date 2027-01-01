use super::*;
use crate::{
    BoundingBox, ClassType, Confidence, Entity, Geometry, Observation, SceneTime, TimeSlice, Value,
};

fn options() -> Options {
    Options {
        by_id: false,
        boxes: true,
        minimum_overlap: 50,
        classification: true,
        confidence: false,
        tolerance: 0.0,
        attributes: String::new(),
    }
}

fn scene(entities: Vec<Entity>) -> Scene {
    Scene::new(TimeSlice::at(SceneTime::Frame(0)))
        .with_entities(entities)
        .unwrap()
}

fn object(id: u64, x: f64, y: f64, size: f64, class: Classification) -> Entity {
    let bounds = BoundingBox::new(x, y, x + size, y + size).unwrap();
    let mut observation = Observation::new(SceneTime::Frame(0), Geometry::Box(bounds));
    observation.classifications.push(class);
    let mut entity = Entity::new(id.into());
    entity.push_observation(observation);
    entity
}

fn car(id: u64, x: f64) -> Entity {
    object(id, x, 0.0, 0.25, Classification::new(ClassType::CAR))
}

#[test]
fn reroutes_the_best_pair_to_leave_the_only_match_for_a_later_row() {
    let mut matcher = Matcher::new(options());
    let right = scene(vec![car(3, 0.25), car(4, 0.3125)]);
    assert!(!matcher.differs(&scene(vec![car(1, 0.25), car(2, 0.1875)]), &right));
    assert!(matcher.differs(&scene(vec![car(1, 0.25)]), &right));
    assert!(matcher.differs(&scene(vec![car(1, 0.1875), car(2, 0.1875)]), &right));
    let left = scene(vec![
        car(1, 0.25),
        Entity::new(5_u64.into()),
        car(2, 0.1875),
        car(6, 0.25),
    ]);
    assert_eq!(
        matcher.compare(&left, &right),
        (&[1, 1, 0][..], &[1, 1][..])
    );
    assert_eq!(
        matcher.compare(&scene(vec![car(1, 0.30)]), &right),
        (&[1][..], &[0, 1][..])
    );
}

#[test]
fn id_matching_uses_the_latest_row_and_distinguishes_missing_confidence() {
    let mut matcher = Matcher::new(Options {
        by_id: true,
        boxes: false,
        confidence: true,
        tolerance: 0.1,
        ..options()
    });
    let scored = |id, value| {
        let mut class = Classification::new(ClassType::CAR);
        class.confidence = Some(Confidence::new(value).unwrap());
        object(id, 0.75, 0.0, 0.25, class)
    };
    let left = scene(vec![car(1, 0.0), car(2, 0.0), scored(1, 0.4), car(3, 0.0)]);
    let right = scene(vec![scored(2, 0.0), car(4, 0.0), scored(1, 0.3)]);
    assert_eq!(
        matcher.compare(&left, &right),
        (&[1, 0, 0][..], &[0, 0, 1][..])
    );
}

#[test]
fn compares_only_selected_sample_cells_by_content_and_kind() {
    let mut matcher = Matcher::new(Options {
        attributes: " color, count , ".into(),
        ..options()
    });
    let entry = |id, blue, count| {
        let mut class = Classification::new(ClassType::CAR);
        let rgb = Value::List(vec![Value::Int(0), Value::Int(0), Value::Int(blue)]);
        class.attributes = vec![
            ("count".into(), count),
            (
                "color".into(),
                Value::List(vec![Value::Map(vec![("rgb".into(), rgb)])]),
            ),
            ("ignored".into(), Value::Int(id as i64)),
        ];
        object(id, 0.25, 0.0, 0.25, class)
    };
    let left = scene(vec![entry(1, 255, Value::Int(1))]);
    let right = scene(vec![
        entry(2, 0, Value::Int(1)),
        entry(3, 255, Value::Bool(true)),
        entry(4, 255, Value::Float(1.0)),
    ]);
    assert_eq!(matcher.compare(&left, &right), (&[1][..], &[0, 0, 1][..]));
}

#[test]
#[ignore = "release timing; run with --ignored --nocapture"]
#[allow(clippy::print_stdout)] // Benchmark output, not application logging.
fn benchmark_differences() {
    use std::{hint::black_box, time::Instant};
    for (count, dense) in [(2000, true), (2000, false), (100, false)] {
        let sample = |shift: f64| {
            scene(
                (0..count)
                    .map(|id| {
                        let slot = if dense { 0 } else { id };
                        let x = (slot % 50) as f64 / 50.0;
                        let y = (slot / 50) as f64 / 40.0;
                        object(id, x + shift, y, 0.01, Classification::new(ClassType::CAR))
                    })
                    .collect(),
            )
        };
        let (a, b) = (sample(0.0), sample(0.00025));
        let mut matcher = Matcher::new(Options {
            minimum_overlap: 95,
            ..options()
        });
        assert!(matcher.compare(&a, &b).0.iter().all(|&v| v == 1));
        let mut times = Vec::new();
        for _ in 0..501 {
            let start = Instant::now();
            black_box(matcher.compare(black_box(&a), black_box(&b)));
            times.push(start.elapsed());
        }
        times.sort_unstable();
        println!(
            "{count} dense={dense}: median {:?}, p95 {:?}",
            times[250], times[475]
        );
    }
}
