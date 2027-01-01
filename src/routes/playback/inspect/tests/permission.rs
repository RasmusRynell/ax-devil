//! Admission and delivery after a following seat loses object-detail permission.
use super::worker::{HeldRead, deliver};
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

#[tokio::test]
async fn withdrawn_details_expire_the_token_and_refuse_both_independent_requests() {
    let folder = tempfile::tempdir().unwrap();
    let (mut viewer, revision) = viewer(folder.path()).await;
    hold(&mut viewer, 10).await;
    let allowed = Arc::new(AtomicBool::new(true));
    let (_holder, authority) = watch::channel(Authority::default());
    let gate = Gate::new(authority, || 0).with_inspection({
        let allowed = allowed.clone();
        Arc::new(move || allowed.load(Ordering::SeqCst))
    });
    gate.open(timeline());
    let mut inspections = Inspections::new(gate.inspection_permission());
    inspections.ask(&viewer, 1, 0, revision, 10, "2".into());
    let InspectionWire::Found {
        continuation: Some(cursor),
        ..
    } = verdict(answer(&mut inspections).await.0)
    else {
        panic!("initial inspection with a continuation");
    };
    let read = InspectionRead {
        request: 2,
        token: cursor.token,
        field: None,
        raw: Some(true),
        pins: None,
        path: false,
        offset: 0,
    };
    let resolve = |s, r, n| viewer.inspect_target(s, r, u64::from(n));
    allowed.store(false, Ordering::SeqCst);
    inspections.continue_read(read.clone(), resolve);
    assert!(matches!(
        denied(&mut inspections, gate.clone()).await,
        ServerMessage::InspectContinued {
            request: 2,
            result: InspectionReadResult::Refused { .. }
        }
    ));

    // Retry before a new selection could independently expire the old capability.
    allowed.store(true, Ordering::SeqCst);
    inspections.continue_read(InspectionRead { request: 3, ..read }, resolve);
    assert!(matches!(
        answer(&mut inspections).await,
        (
            ServerMessage::InspectContinued {
                request: 3,
                result: InspectionReadResult::Refused { .. }
            },
            None
        )
    ));

    allowed.store(false, Ordering::SeqCst);
    inspections.ask(&viewer, 4, 0, revision, 10, "2".into());
    inspections.ask_fields(&viewer, 5, 0, revision, 10, vec!["raw.frame_number".into()]);
    assert!(inspections.objects.running.is_none() && inspections.searches.running.is_none());
    let replies = [
        denied(&mut inspections, gate.clone()).await,
        denied(&mut inspections, gate).await,
    ];
    assert!(replies.iter().any(|message| matches!(
        message,
        ServerMessage::Inspected {
            request: 4,
            inspection: InspectionWire::Unavailable,
            ..
        }
    )));
    assert!(replies.iter().any(|message| matches!(
        message,
        ServerMessage::InspectedFields {
            request: 5,
            objects: None,
            ..
        }
    )));

    allowed.store(true, Ordering::SeqCst);
    inspections.ask_fields(&viewer, 6, 0, revision, 10, vec!["raw.frame_number".into()]);
    assert!(matches!(
        answer(&mut inspections).await.0,
        ServerMessage::InspectedFields { request: 6, objects: Some(objects), .. } if objects.len() == 2
    ));
    inspections.ask(&viewer, 7, 0, revision, 10, "2".into());
    assert!(matches!(
        verdict(answer(&mut inspections).await.0),
        InspectionWire::Found { .. }
    ));
}

#[tokio::test]
async fn a_blocking_inspection_finishing_after_permission_withdrawal_is_refused_not_delivered() {
    let folder = tempfile::tempdir().unwrap();
    let (mut viewer, revision) = viewer(folder.path()).await;
    hold(&mut viewer, 10).await;
    let (track, snapshot, frame) = viewer.inspect_target(0, revision, 10).unwrap();
    let (release, held) = std::sync::mpsc::channel();
    let release = ReleaseOnDrop(release);
    let track = Arc::new(HeldRead::new(track, Some(held)));
    let allowed = Arc::new(AtomicBool::new(true));
    let (_holder, authority) = watch::channel(Authority::Follow {
        intent: ClockIntent {
            frame: 10,
            playing: false,
            speed_centi: 100,
            at_us: 0,
        },
    });
    let gate = Gate::new(authority, || 0).with_inspection({
        let allowed = allowed.clone();
        Arc::new(move || allowed.load(Ordering::SeqCst))
    });
    gate.open(timeline());
    assert!(gate.admits(&(frame..=frame)));
    let mut inspections = Inspections::new(gate.inspection_permission());
    inspections.ask_target(
        0,
        0,
        revision,
        10,
        "2".into(),
        Some((track.clone(), snapshot, frame)),
    );
    bounded("held Scene read started", track.started.notified()).await;
    allowed.store(false, Ordering::SeqCst);
    drop(release);
    let outgoing = bounded("withdrawn inspection answer", inspections.next()).await;
    let replies = deliver(gate, vec![outgoing]).await;
    assert!(
        matches!(
            replies.as_slice(),
            [ServerMessage::Inspected {
                inspection: InspectionWire::Unavailable,
                ..
            }]
        ),
        "the viewer is told the sample is unavailable, not given its fields"
    );
}

async fn denied(inspections: &mut Inspections, gate: Gate) -> ServerMessage {
    let outgoing = bounded("permission refusal returned", inspections.next()).await;
    assert!(outgoing.frames.is_none() && outgoing.data.is_none());
    let mut replies = deliver(gate, vec![outgoing]).await;
    assert_eq!(
        replies.len(),
        1,
        "non-data refusal reaches even a denied principal"
    );
    replies.pop().unwrap()
}
