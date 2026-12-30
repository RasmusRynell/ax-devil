//! A playback socket can still inspect held samples after refusing a stale revision.

use crate::common;

use api_types::{
    inspect::InspectionWire,
    playback::{ClientMessage, Direction, LanePolicyWire, ServerMessage, StickyWire},
};
use common::{Backend, Event, Viewer, fixture};
use scene::inspection::{FieldGroup, Leaf};

async fn next(viewer: &mut Viewer, deadline: tokio::time::Instant) -> Event {
    match tokio::time::timeout_at(deadline, viewer.next())
        .await
        .expect("playback deadline")
    {
        Event::Closed => panic!("socket closed during inspection"),
        Event::Message(ServerMessage::Error(error)) => panic!("playback failed: {error:?}"),
        event => event,
    }
}

/// Object 2 first appears in sample 1.
async fn viewer_holding_both_samples(backend: &Backend) -> (Viewer, u32) {
    let gt =
        backend.mot_file("1,1,10,10,20,20,1,1,1\n2,1,12,10,20,20,1,1,1\n2,2,40,10,20,20,1,1,1\n");
    let id = backend
        .add_with_overlays(&fixture("cfr_h264_gop10_bf2.mp4"), &[gt])
        .await;
    let mut viewer = backend.viewer().await;
    viewer.open(&id.ticket(), None).await;
    viewer.opened().await;
    viewer.want(0, 5, 0, Direction::Forward).await;
    viewer
        .send(&ClientMessage::LanePolicy {
            lane: 0,
            revision: 1,
            policy: LanePolicyWire {
                basis: None,
                tolerance_ms: None,
                sticky: StickyWire {
                    enabled: false,
                    timeout_ms: None,
                },
            },
            subscribed: true,
        })
        .await;
    let deadline = tokio::time::Instant::now() + common::WAIT;
    let mut held = [None; 2];
    loop {
        if let Event::Sample(item) = next(&mut viewer, deadline).await {
            assert_eq!(item.source, 0);
            held[item.sample as usize] = Some(item.revision);
            if let [Some(first), Some(second)] = held {
                assert_eq!(first, second);
                return (viewer, first);
            }
        }
    }
}

/// Asks about an object and reads until the answer.
async fn inspect(
    viewer: &mut Viewer,
    request: u32,
    data_revision: u32,
    sample: u32,
    entity: &str,
) -> InspectionWire {
    viewer
        .send(&ClientMessage::Inspect {
            request,
            source: 0,
            data_revision,
            sample,
            entity: entity.into(),
        })
        .await;
    let deadline = tokio::time::Instant::now() + common::WAIT;
    loop {
        if let Event::Message(ServerMessage::Inspected {
            request: echoed,
            source: s,
            data_revision: r,
            sample: n,
            entity: e,
            inspection,
        }) = next(viewer, deadline).await
        {
            assert_eq!(
                (echoed, s, r, n, e.as_str()),
                (request, 0, data_revision, sample, entity)
            );
            return inspection;
        }
    }
}

#[tokio::test]
async fn a_stale_revision_is_refused_then_the_same_socket_can_inspect_held_samples() {
    let backend = Backend::start().await;
    let (mut viewer, revision) = viewer_holding_both_samples(&backend).await;
    assert_eq!(
        inspect(&mut viewer, 21, revision + 1, 1, "2").await,
        InspectionWire::Unavailable
    );

    let InspectionWire::Found {
        fields, truncated, ..
    } = inspect(&mut viewer, 22, revision, 1, "2").await
    else {
        panic!("object 2 is in sample 1");
    };
    assert!(!truncated);
    assert!(
        fields.iter().all(|field| field.origin.is_none()),
        "MOT has no Debug fields"
    );
    let value = |group, name: &str| {
        fields
            .iter()
            .find(|field| field.group == group && field.path == [name])
            .map(|field| field.value.clone())
    };
    assert_eq!(
        value(FieldGroup::Geometry, "x"),
        Some(Leaf::Float(40.0 / f64::from(common::MOT_SIZE.0)))
    );
    assert_eq!(value(FieldGroup::Raw, "frame_number"), Some(Leaf::Int(1)));
    let order: Vec<_> = fields.iter().map(|field| field.group as u8).collect();
    assert!(order.is_sorted(), "groups are in display order");

    assert_eq!(
        inspect(&mut viewer, 23, revision, 0, "2").await,
        InspectionWire::Absent,
        "object 2 is not in sample 0"
    );
}
