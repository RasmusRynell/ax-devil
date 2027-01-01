//! Pins and token-bound copy actions through production CVAT inputs.
use super::*;
use api_types::inspect::InspectionPin;

#[tokio::test]
async fn restarting_a_partial_pin_scan_preserves_resolved_copy_addresses() {
    let (_folder, viewer, revision) = pin_viewer().await;
    let mut inspections = Inspections::default();
    inspections.ask(&viewer, 0, 0, revision, 10, "cvat_track_7".into());
    let InspectionWire::Found {
        continuation: Some(cursor),
        fields,
        ..
    } = verdict(answer(&mut inspections).await.0)
    else {
        panic!("first page");
    };
    let visible = fields
        .iter()
        .find_map(|field| field.cut)
        .expect("a visible value to copy")[0] as u32;
    assert!(
        fields
            .iter()
            .all(|field| field.path.last().map(String::as_str) != Some("field05000")),
        "the resolved pin is off-page"
    );
    let wanted: Vec<_> = ["field05000", "field11000"]
        .map(|name| InspectionPin {
            group: FieldGroup::Debug,
            identity: None,
            path: ["cvat", "shape", "extra", name].map(String::from).into(),
        })
        .into();
    let read = InspectionRead {
        pins: Some(wanted.clone()),
        request: 1,
        token: cursor.token,
        field: None,
        raw: None,
        path: false,
        offset: 0,
    };
    let mut offset = 0;
    let mut scan = ScanBudget::new(12_100);
    let (ordinal, scan_next) = loop {
        scan.step();
        let InspectionReadResult::Pins { fields, next } = resolve_read(
            &mut inspections,
            &viewer,
            InspectionRead {
                offset,
                ..read.clone()
            },
        )
        .await
        else {
            panic!("pin scan");
        };
        if let Some((index, field)) = fields.first() {
            assert_eq!(
                *index, 0,
                "first pin resolved while the later one is pending"
            );
            assert_eq!(fields.len(), 1);
            break (
                field.cut.expect("whole-value copy address")[0] as u32,
                next.expect("later pin still pending"),
            );
        }
        offset = next.expect("first pin exists");
    };
    let copy = InspectionRead {
        pins: None,
        field: Some(ordinal),
        offset: 0,
        ..read.clone()
    };
    // The nonempty reply above was not accepted by the client. A visible-value copy supersedes it.
    assert_chunk(
        resolve_read(
            &mut inspections,
            &viewer,
            InspectionRead {
                field: Some(visible),
                ..copy.clone()
            },
        )
        .await,
        "a",
    );
    let InspectionReadResult::Pins { fields, next } =
        resolve_read(&mut inspections, &viewer, read.clone()).await
    else {
        panic!("restarted scan");
    };
    assert_eq!(
        fields.len(),
        1,
        "restart replays the discarded nonempty reply before scanning reaches its field"
    );
    assert_eq!(fields[0].0, 0);
    assert_eq!(fields[0].1.cut, Some([u64::from(ordinal), 128 * 1024]));
    assert_eq!(fields[0].1.value, Leaf::Text("x".repeat(16 * 1024)));
    assert!(next.is_some_and(|next| next < scan_next));
    assert_chunk(
        resolve_read(&mut inspections, &viewer, copy.clone()).await,
        "x",
    );
    let mut offset = next.unwrap();
    let mut scan = ScanBudget::new(12_100);
    loop {
        scan.step();
        let InspectionReadResult::Pins { fields, next } = resolve_read(
            &mut inspections,
            &viewer,
            InspectionRead {
                offset,
                ..read.clone()
            },
        )
        .await
        else {
            panic!("remaining pin scan");
        };
        assert!(
            fields.iter().all(|(index, _)| *index == 1),
            "only unresolved pins are scanned again"
        );
        if let Some(next) = next {
            offset = next;
        } else {
            assert_eq!(fields.len(), 1, "the later pin resolves");
            assert_eq!(fields[0].1.value, Leaf::Text("11000".into()));
            break;
        }
    }
    assert!(matches!(
        resolve_read(
            &mut inspections,
            &viewer,
            InspectionRead {
                pins: Some(vec![wanted[1].clone()]),
                ..read
            }
        )
        .await,
        InspectionReadResult::Pins { .. }
    ));
    {
        let state = inspections.cursor.as_ref().unwrap().5.lock().unwrap();
        assert!(
            !state.pins.fields.contains_key(&(ordinal as usize)),
            "a changed pin set drops the retained pin address"
        );
    }
    assert_chunk(resolve_read(&mut inspections, &viewer, copy).await, "x");
}

fn assert_chunk(result: InspectionReadResult, expected: &str) {
    let InspectionReadResult::Chunk { text, total, next } = result else {
        panic!("expected a copyable field");
    };
    assert_eq!(total, 128 * 1024);
    assert_eq!(next, Some(65_536));
    assert_eq!(text, expected.repeat(65_536));
}

#[tokio::test]
async fn re_pinning_the_only_pin_replays_its_value_on_the_same_paused_sample() {
    let (_folder, viewer, revision) = pin_viewer().await;
    let mut inspections = Inspections::default();
    inspections.ask(&viewer, 0, 0, revision, 10, "cvat_track_7".into());
    let InspectionWire::Found {
        continuation: Some(cursor),
        ..
    } = verdict(answer(&mut inspections).await.0)
    else {
        panic!("capability");
    };
    let read = InspectionRead {
        pins: Some(vec![InspectionPin {
            group: FieldGroup::Debug,
            identity: None,
            path: ["cvat", "shape", "extra", "field05000"]
                .map(String::from)
                .into(),
        }]),
        request: 1,
        token: cursor.token,
        field: None,
        raw: None,
        path: false,
        offset: 0,
    };
    let mut offset = 0;
    let mut scan = ScanBudget::new(12_100);
    let resolved = loop {
        scan.step();
        let InspectionReadResult::Pins { mut fields, next } = resolve_read(
            &mut inspections,
            &viewer,
            InspectionRead {
                offset,
                ..read.clone()
            },
        )
        .await
        else {
            panic!("pin scan");
        };
        if next.is_none() {
            assert_eq!(fields.len(), 1);
            break fields.pop().unwrap();
        }
        offset = next.unwrap();
    };
    assert_eq!(resolved.0, 0);
    assert_eq!(resolved.1.path, ["cvat", "shape", "extra", "field05000"]);
    assert_eq!(resolved.1.value, Leaf::Text("x".repeat(16 * 1024)));
    // Unpinning the last pin sends nothing. Re-pinning requests the same set at zero on the same capability.
    let InspectionReadResult::Pins { fields, next } =
        resolve_read(&mut inspections, &viewer, read.clone()).await
    else {
        panic!("re-pinned scan");
    };
    assert_eq!(
        fields.as_slice(),
        std::slice::from_ref(&resolved),
        "an existing re-pinned field must not become Not present"
    );
    assert_eq!(
        next, None,
        "a fully replayed set settles without another request"
    );
    assert_chunk(
        resolve_read(
            &mut inspections,
            &viewer,
            InspectionRead {
                pins: None,
                field: Some(resolved.1.cut.unwrap()[0] as u32),
                ..read
            },
        )
        .await,
        "x",
    );
}

pub(super) async fn pin_viewer() -> (tempfile::TempDir, ViewerOverlays, u32) {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("pins.xml");
    let extra = (0..12000)
        .map(|i| {
            let value = match i {
                0 => format!("{}{}", "a".repeat(65_536), "b".repeat(65_536)),
                5000 => format!("{}{}", "x".repeat(65_536), "y".repeat(65_536)),
                _ => i.to_string(),
            };
            format!("<field{i:05}>{value}</field{i:05}>")
        })
        .collect::<String>();
    let boxes = (0..90).map(|frame| format!("<box frame=\"{frame}\" outside=\"0\" xtl=\"10\" ytl=\"10\" xbr=\"30\" ybr=\"30\">{}</box>", if frame == 10 { format!("<extra>{extra}</extra>") } else { String::new() })).collect::<String>();
    std::fs::write(&path, format!("<annotations><meta><task><size>90</size><mode>interpolation</mode><original_size><width>64</width><height>48</height></original_size></task></meta><track id=\"7\" label=\"Car\">{boxes}</track></annotations>")).unwrap();
    let (mut viewer, revision) = open_overlay(OverlayRef {
        label: "Pins".into(),
        slot: "Pins".into(),
        source: workspace::LaneSource::File(path),
        handler: "CVAT".into(),
        options: handler_api::Settings::new(),
        metadata: Default::default(),
    })
    .await;
    hold(&mut viewer, 10).await;
    (folder, viewer, revision)
}

#[tokio::test]
async fn rejected_tokens_leave_the_current_capability_usable_through_viewer_resolution() {
    let (_folder, mut viewer, revision) = pin_viewer().await;
    let mut owner = Inspections::default();
    owner.ask(&viewer, 1, 0, revision, 10, "cvat_track_7".into());
    let InspectionWire::Found {
        continuation: Some(a),
        ..
    } = verdict(answer(&mut owner).await.0)
    else {
        panic!("capability A");
    };
    owner.ask(&viewer, 2, 0, revision, 10, "cvat_track_7".into());
    // A pre-token cancellation of A arrives after B has started but before its first reply.
    release_message(
        &mut owner,
        serde_json::json!({"type": "InspectRelease", "request": 1}),
    );
    let InspectionWire::Found {
        continuation: Some(b),
        fields,
        ..
    } = verdict(answer(&mut owner).await.0)
    else {
        panic!("capability B");
    };
    let visible = fields.iter().find(|field| field.cut.is_some()).unwrap();
    assert_eq!(visible.path, ["cvat", "shape", "extra", "field00000"]);
    assert_eq!(visible.origin, Some(scene::inspection::FieldOrigin::Source));
    let ordinal = visible.cut.unwrap()[0] as u32;
    let read = InspectionRead {
        token: b.token,
        request: 3,
        pins: None,
        field: None,
        raw: None,
        path: false,
        offset: b.next.unwrap(),
    };
    for token in [a.token, "not-a-capability".into()] {
        release_message(
            &mut owner,
            serde_json::json!({"type": "InspectRelease", "token": token}),
        );
        assert_expired(
            resolve_read(
                &mut owner,
                &viewer,
                InspectionRead {
                    token,
                    ..read.clone()
                },
            )
            .await,
        );
    }
    assert!(
        matches!(
            resolve_read(&mut owner, &viewer, read.clone()).await,
            InspectionReadResult::Page { .. }
        ),
        "capability B still pages after stale releases and rejected tokens"
    );
    let pin = InspectionRead {
        offset: 0,
        pins: Some(vec![InspectionPin {
            group: visible.group,
            identity: Some(visible.identity.clone().expect("field identity")),
            path: Vec::new(),
        }]),
        ..read.clone()
    };
    let InspectionReadResult::Pins { fields, next } = resolve_read(&mut owner, &viewer, pin).await
    else {
        panic!("B still resolves pins");
    };
    assert_eq!(fields.len(), 1);
    assert_eq!(fields[0].1.path, visible.path);
    assert_eq!(fields[0].1.cut, Some([u64::from(ordinal), 128 * 1024]));
    assert_eq!(next, None);
    // The copied field is off the current page; its pin address must survive too.
    for (offset, expected) in [(0, "a"), (65_536, "b")] {
        let InspectionReadResult::Chunk { text, total, next } = resolve_read(
            &mut owner,
            &viewer,
            InspectionRead {
                offset,
                field: Some(ordinal),
                ..read.clone()
            },
        )
        .await
        else {
            panic!("B still copies");
        };
        assert_eq!(text, expected.repeat(65_536));
        assert_eq!(total, 128 * 1024);
        assert_eq!(next, if offset == 0 { Some(65_536) } else { None });
    }
    let InspectionReadResult::Chunk {
        text, next: None, ..
    } = resolve_read(
        &mut owner,
        &viewer,
        InspectionRead {
            offset: 0,
            raw: Some(true),
            ..read.clone()
        },
    )
    .await
    else {
        panic!("B still copies Raw");
    };
    let raw: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(raw["frame_number"], 10);
    hold(&mut viewer, 40).await;
    assert_expired(resolve_read(&mut owner, &viewer, read).await);
    assert!(
        owner.cursor.is_none(),
        "a matching token expires when its held sample is gone"
    );
    owner.ask(&viewer, 6, 0, revision, 40, "cvat_track_7".into());
    // The worker can finish before the socket delivers its first token. Hold that completed reply until release.
    let outgoing = bounded("first reply ready before token delivery", owner.next()).await;
    assert!(outgoing.frames.is_some(), "the held reply contains data");
    release_message(
        &mut owner,
        serde_json::json!({"type": "InspectRelease", "request": 6}),
    );
    assert!(
        owner.cursor.is_none(),
        "a matching pre-token cancellation releases the capability"
    );
    let (_authority, receiver) = watch::channel(Authority::default());
    let gate = Gate::new(receiver, || 0);
    gate.open(timeline());
    assert!(
        super::worker::deliver(gate, vec![outgoing])
            .await
            .is_empty(),
        "a matching pre-token cancellation suppresses even a completed reply"
    );
}

fn release_message(owner: &mut Inspections, message: serde_json::Value) {
    let message = serde_json::from_value(message).expect("release wire identity");
    assert!(
        owner
            .handle(message, |_, _, _| panic!("release needs no sample"))
            .is_none()
    );
}

fn assert_expired(result: InspectionReadResult) {
    assert!(matches!(result, InspectionReadResult::Refused { reason }
        if reason == "Inspection expired; select the object again"));
}
