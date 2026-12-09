//! The ADF v1 Object Snapshot format (`com.axis.scene.object_snapshot.v1`): `{object_track_id, timestamp, data,
//! crop_box, class?}`. One record becomes one Scene carrying an entity with its cropped image and observation.

use scene::{Entity, Geometry, Observation, Scene, SceneTime, TimeSlice};

use super::{
    Notes,
    parse::{Object, entity_id, image, object, present, v1_classification},
};

/// A v1 object snapshot record, which may be wrapped as `{"object_snapshot": {...}}` or `{"snapshot": {...}}`.
pub(super) fn read_v1(record: &Object, _notes: &mut Notes) -> Result<Vec<Scene>, String> {
    let payload =
        match present(record.get("object_snapshot")).or_else(|| present(record.get("snapshot"))) {
            Some(wrapped) => object(wrapped, "the object snapshot")?,
            None => record,
        };
    let id = entity_id(payload.get("object_track_id"), "object_track_id")?;
    let picture = image(&serde_json::Value::Object(payload.clone()), true)?;
    let at = TimeSlice::at(SceneTime::Timestamp(picture.timestamp));
    let mut observation = Observation::new(at.start(), Geometry::Box(picture.bounding_box));
    if let Some(class) = present(payload.get("class")) {
        observation
            .classifications
            .push(v1_classification(object(class, "a class")?)?);
    }
    let mut entity = Entity::new(id);
    entity.push_observation(observation);
    entity.images.push(picture);
    Scene::new(at)
        .with_entities(vec![entity])
        .map(|scene| vec![scene])
        .map_err(|error| error.to_string())
}
