//! Built-in Scene decoders: overlay files and records turned into Scenes (MOT, UVG-VCM, ONVIF XML, CVAT, ADF).
//!
//! They implement [`handler_api::Decoder`]; these are not the playback crate's video decoders. The registry that
//! finds them by id or file name is [`crate::Handlers`].

mod adf;
mod cvat;
mod iso8601;
mod mot;
mod onvif_xml;
mod uvg_vcm;

use std::sync::Arc;

use handler_api::Decoder;
use scene::{ClassRule, FilterOption, FilterPolicy, Name};

type ClassFilter = (&'static str, &'static str, &'static str);
const FACES: ClassFilter = ("show_faces", "Faces", "face");

/// Axis decoders share the first twelve mask bits. The remaining classes are in format order.
fn axis_filters(name: &'static str, tail: &[ClassFilter]) -> FilterPolicy {
    let common = [
        ("show_unknown", "Unknown", "unknown"),
        ("show_humans", "Humans", "human"),
        ("show_heads", "Heads", "head"),
        ("show_vehicles", "Vehicles", "vehicle"),
        ("show_vehicles_other", "Vehicles (Other)", "vehicle_other"),
        ("show_cars", "Cars", "car"),
        ("show_buses", "Buses", "bus"),
        ("show_trucks", "Trucks", "truck"),
        ("show_bikes", "Bikes", "bike"),
        ("show_bicycles", "Bicycles", "bicycle"),
        ("show_animals", "Animals", "animal"),
        ("show_license_plates", "License Plates", "license_plate"),
    ];
    let mut options = Vec::with_capacity(common.len() + tail.len() + 1);
    let mut types = Vec::with_capacity(common.len() + tail.len());
    for &(id, label, class) in common.iter().chain(tail) {
        types.push(Name::from(class));
        options.push(FilterOption {
            id: id.into(),
            label: label.into(),
            default_enabled: true,
            rule: ClassRule {
                types: vec![class.into()],
                include_empty: class == "unknown",
                exclude: false,
            },
        });
    }
    options.push(FilterOption {
        id: "show_other".into(),
        label: "Other".into(),
        default_enabled: true,
        rule: ClassRule {
            types,
            include_empty: false,
            exclude: true,
        },
    });
    FilterPolicy { name, options }
}

/// Every built-in decoder.
pub fn decoders() -> Vec<Arc<dyn Decoder>> {
    let mut decoders: Vec<Arc<dyn Decoder>> = vec![
        Arc::new(mot::MotDecoder::new()),
        Arc::new(uvg_vcm::UvgVcmDecoder::new()),
        Arc::new(onvif_xml::OnvifXmlDecoder::new()),
        Arc::new(cvat::CvatDecoder::new()),
    ];
    decoders.extend(adf::decoders());
    decoders
}
