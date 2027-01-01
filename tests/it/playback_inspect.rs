//! Inspecting held samples and reading stored object pictures.

use crate::common;

use api_types::{
    inspect::InspectionWire,
    playback::{ClientMessage, Direction, LanePolicyWire, ServerMessage, StickyWire},
};
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use common::{Backend, Event, Viewer, fixture};
use scene::inspection::{FieldGroup, Leaf};
use sessions::session::{Access, Command, Control, Overlay};
use tower::ServiceExt;
use workspace::intake::{NewOverlay, video};

#[tokio::test]
async fn guest_snapshots_follow_object_details_in_the_current_view() {
    let backend = Backend::start().await;
    let path = backend.folder.path().join("pictures.jsonl");
    std::fs::write(
        &path,
        r#"{"object_track_id":"car","timestamp":"2024-07-01T12:00:00Z","data":"aW1n","crop_box":{"left":0.1,"top":0.2,"right":0.5,"bottom":0.8}}"#,
    )
    .unwrap();
    let picture = NewOverlay {
        path,
        handler: Some("ADF_V1_OBJECT_SNAPSHOT".into()),
        label: None,
        slot: None,
        options: Default::default(),
    };
    let item = video(
        &fixture("cfr_h264_gop10_bf2.mp4"),
        &[picture],
        &backend.state.plugins.handlers(),
    )
    .unwrap();
    let other = backend.add_item(item.clone()).await;
    let added = backend.add_item(item).await;
    let owner = added.owner;
    let control = |change| owner.command(Command::Control(change)).unwrap();
    control(Control::Share {
        access: Access::Explore,
    });
    let link = owner.state().sharing.as_ref().unwrap().link.clone();
    let guest = backend
        .state
        .sessions
        .join(&link, Default::default())
        .unwrap();
    let router = ax_devil::app(backend.state.clone());
    let get = async |path: String| {
        let request = Request::get(path)
            .header("host", "127.0.0.1")
            .header("x-join-link", link.to_string())
            .header("x-seat-token", guest.resume_token().to_string())
            .body(Body::empty())
            .unwrap();
        router.clone().oneshot(request).await.unwrap()
    };
    let query = |session| format!("session={session}&entry={}", added.key.entry);
    let snapshot = |session| {
        get(format!(
            "/api/entity-snapshot?{}&entity=car",
            query(session)
        ))
    };
    let session = owner.session();
    let response = snapshot(session).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 8).await.unwrap();
    assert_eq!(&bytes[..], b"img");
    assert_eq!(
        snapshot(other.owner.session()).await.status(),
        StatusCode::NOT_FOUND
    );
    let thumbnail = get(format!("/api/thumbnail?{}", query(session))).await;
    assert_eq!(thumbnail.status(), StatusCode::UNAUTHORIZED);

    let details = |shown| Command::SetOverlay {
        overlay: Overlay::ObjectDetails,
        shown,
    };
    control(Control::SetPluginViews { enabled: true });
    owner.command(details(false)).unwrap();
    assert_eq!(snapshot(session).await.status(), StatusCode::UNAUTHORIZED);
    guest.command(details(true)).unwrap();
    assert_eq!(snapshot(session).await.status(), StatusCode::OK);
    control(Control::Stop);
    assert_eq!(snapshot(session).await.status(), StatusCode::UNAUTHORIZED);
}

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
