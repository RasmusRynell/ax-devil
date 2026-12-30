use super::*;

#[test]
fn expanded_live_defaults_never_appear_in_refusals() {
    const SENTINEL: &str = "AX-SYNTHETIC-SECRET";
    let mut rtsp = defaults();
    rtsp.overlay = LiveMode::Rtsp;
    rtsp.rtsp_handler = SENTINEL.into();
    let mut mqtt = defaults();
    mqtt.overlay = LiveMode::Mqtt;
    mqtt.mqtt.handler = SENTINEL.into();
    mqtt.mqtt.source_key = format!("{SENTINEL}#1");
    let mut hub = defaults();
    hub.overlay = LiveMode::DataHub;
    hub.datahub.handler = SENTINEL.into();
    hub.datahub.topic = format!("{SENTINEL}.topic");
    for values in [rtsp, mqtt, hub] {
        let error = live(host("127.0.0.1"), &values, &Handlers::built_in()).unwrap_err();
        assert_eq!(
            error.code,
            ErrorCode::UnknownHandler,
            "{:?}",
            values.overlay
        );
        assert_eq!(error.location, Some(Location::field("handler")));
        assert!(!error.reason.contains(SENTINEL), "{error}");
    }
}
