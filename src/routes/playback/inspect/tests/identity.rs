//! Capability identity and release through real viewer overlays.
use super::*;
use api_types::inspect::InspectionRelease;

#[tokio::test]
async fn a_cursor_is_bound_to_its_socket_and_release_frees_its_cached_input() {
    let folder = tempfile::tempdir().unwrap();
    let (mut viewer, revision) = viewer(folder.path()).await;
    hold(&mut viewer, 10).await;
    let mut inspections = Inspections::default();
    inspections.ask(&viewer, 0, 0, revision, 10, "2".into());
    let (message, _) = answer(&mut inspections).await;
    let InspectionWire::Found {
        continuation: Some(cursor),
        ..
    } = verdict(message)
    else {
        panic!("cursor");
    };
    let read = InspectionRead {
        pins: None,
        raw: None,
        path: false,
        token: cursor.token,
        request: 1,
        field: None,
        offset: 0,
    };
    let mut other_seat = Inspections::default();
    assert!(matches!(
        resolve_read(&mut other_seat, &viewer, read.clone()).await,
        InspectionReadResult::Refused { .. }
    ));
    assert!(matches!(
        resolve_read(&mut inspections, &viewer, read.clone()).await,
        InspectionReadResult::Page { .. }
    ));
    let position = inspections.cursor.as_ref().unwrap().5.clone();
    {
        let state = position.lock().unwrap();
        assert!(state.scene.is_some() && state.traversal.is_some());
    }
    inspections.release_read(&InspectionRelease::Token {
        token: read.token.clone(),
    });
    {
        let state = position.lock().unwrap();
        assert!(state.scene.is_none() && state.traversal.is_none());
    }
    assert!(matches!(
        resolve_read(&mut inspections, &viewer, read).await,
        InspectionReadResult::Refused { .. }
    ));
}
