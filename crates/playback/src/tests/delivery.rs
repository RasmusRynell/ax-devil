use crate::Direction::{Backward, Forward};
use crate::testing::{Fixture, deliveries, poll_now, want};
use crate::{Delivery, Priority, rank};
use foundation::{ErrorCode, UserError};

fn frames(ids: &[u64]) -> Vec<(u64, bool)> {
    ids.iter().map(|&id| (id, false)).collect()
}

#[test]
fn delivery_is_playhead_first_then_nearest_in_the_direction_of_travel() {
    let mut fx = Fixture::new(60, 10, 200);
    let mut session = fx.session();
    session.want(want(10, 3, 2, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut session), frames(&[10, 11, 12, 13, 9, 8]));
    assert!(
        deliveries(&mut session).is_empty(),
        "everything in the window was sent"
    );

    session.want(want(30, 1, 3, Backward));
    fx.drain();
    assert_eq!(deliveries(&mut session), frames(&[30, 29, 28, 27, 31]));
}

#[test]
fn next_rank_is_the_rank_of_the_frame_the_next_delivery_returns_and_sends_nothing() {
    let mut fx = Fixture::new(60, 10, 200);
    let mut session = fx.session();
    assert_eq!(session.next_rank(), None, "no want yet");
    session.want(want(10, 3, 2, Forward));
    fx.drain();
    for _ in 0..6 {
        let ranked = session.next_rank();
        assert_eq!(ranked, session.next_rank(), "peeking does not send");
        let Some(Some(Delivery::Frame(frame))) = poll_now(session.next_delivery()) else {
            panic!("a frame is waiting");
        };
        assert_eq!(
            ranked,
            Some(rank(Forward, 10, frame.id().sequence_id)),
            "frame {}",
            frame.id().sequence_id
        );
    }
    assert_eq!(session.next_rank(), None, "the window was sent");
}

#[test]
fn a_frame_is_sent_once_per_window_residency_and_again_after_it_re_enters() {
    let mut fx = Fixture::new(60, 10, 200);
    let mut session = fx.session();
    session.want(want(10, 3, 2, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut session).len(), 6);

    session.want(want(11, 3, 2, Forward));
    fx.drain();
    assert_eq!(
        deliveries(&mut session),
        frames(&[14]),
        "only the frame that entered"
    );

    session.want(want(40, 3, 2, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut session), frames(&[40, 41, 42, 43, 39, 38]));

    let decoded = fx.log.decoded().len();
    session.want(want(10, 3, 2, Forward));
    assert_eq!(
        deliveries(&mut session),
        frames(&[10, 11, 12, 13, 9, 8]),
        "resent from the cache, with nothing to decode"
    );
    fx.drain();
    assert_eq!(fx.log.decoded().len(), decoded);
}

#[test]
fn a_failed_frame_is_reported_alone_and_never_decoded_again() {
    let mut fx = Fixture::new(60, 10, 200);
    crate::lock(&fx.log.failing)
        .insert(12, UserError::new(ErrorCode::DecodeFailed, "corrupt data"));
    let mut session = fx.session();
    session.want(want(10, 5, 0, Forward));
    fx.drain();

    assert_eq!(
        deliveries(&mut session),
        [
            (10, false),
            (11, false),
            (12, true),
            (13, false),
            (14, false),
            (15, false)
        ]
    );
    session.want(want(40, 0, 0, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut session), frames(&[40]));
    session.want(want(12, 0, 0, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut session), [(12, true)]);
    fx.drain();
    assert_eq!(fx.log.decoded().iter().filter(|&&id| id == 12).count(), 1);
}

#[test]
fn a_late_viewer_shares_an_uncached_frame_in_either_read_order() {
    for late_first in [true, false] {
        let mut fx = Fixture::with_allowance(60, 10, 50);
        let mut first = fx.session();
        first.want(want(3, 0, 0, Forward));
        fx.drain();
        assert_eq!(first.next_rank(), Some((0, 0)));
        assert!(!first.cached().contains(3));

        let mut late = fx.session();
        late.want(want(3, 0, 0, Forward));
        fx.drain();
        assert_eq!(late.next_rank(), Some((0, 0)));
        let readers = if late_first {
            [&mut late, &mut first]
        } else {
            [&mut first, &mut late]
        };
        for reader in readers {
            assert_eq!(deliveries(reader), frames(&[3]));
            fx.drain();
        }

        // The original viewer closes with its next frame still unread.
        first.want(want(4, 2, 0, Forward));
        fx.drain();
        late.want(want(4, 2, 0, Forward));
        drop(first);
        fx.drain();
        assert_eq!(deliveries(&mut late), frames(&[4]));
        fx.drain();
        assert_eq!(fx.source.cache.used_bytes(), 0);
        assert_eq!(
            fx.log.decoded(),
            [0, 1, 2, 3, 4],
            "late first: {late_first}"
        );
    }
}

#[test]
fn seeking_and_clearing_demand_release_only_frames_without_another_reader() {
    let mut fx = Fixture::with_allowance(60, 10, 50);
    let first = fx.session();
    let mut late = fx.session();
    first.want(want(3, 0, 0, Forward));
    fx.drain();
    late.want(want(3, 0, 0, Forward));
    first.want(want(4, 0, 0, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut late), frames(&[3]));
    fx.drain();
    first.clear_want();
    fx.drain();
    assert_eq!(fx.log.decoded(), [0, 1, 2, 3, 4]);

    // Neither the consumed frame nor the abandoned one should survive for a new viewer.
    let mut probe = fx.session();
    for frame in [3, 4] {
        probe.want(want(frame, 0, 0, Forward));
        assert_eq!(
            probe.next_rank(),
            None,
            "frame {frame} must need a new decode"
        );
        fx.drain();
        assert_eq!(deliveries(&mut probe), frames(&[frame]));
    }
}

#[test]
fn synced_viewers_share_the_full_prefetch_budget_across_priorities() {
    let mut fx = Fixture::new(200, 20, 24);
    let mut viewers = [fx.session(), fx.session(), fx.session()];
    for (viewer, priority) in
        viewers
            .iter()
            .zip([Priority::High, Priority::Normal, Priority::Normal])
    {
        let mut report = want(50, 15, 8, Forward);
        report.priority = priority;
        viewer.want(report);
    }
    fx.drain();
    let expected = frames(&(42..=65).collect::<Vec<_>>());
    for viewer in &mut viewers {
        let mut got = deliveries(viewer);
        got.sort_unstable();
        assert_eq!(got, expected);
    }
}

#[test]
fn two_sessions_share_one_cache_share_and_each_get_their_own_frames() {
    let mut fx = Fixture::new(120, 10, 24);
    let mut first = fx.session();
    let mut second = fx.session();
    first.want(want(10, 20, 3, Forward));
    second.want(want(80, 20, 3, Forward));
    fx.drain();

    assert_eq!(
        fx.cached().ranges(),
        [9..=20, 79..=90],
        "one share, split between the two"
    );
    assert!(fx.source.cache.used_bytes() <= fx.source.cache.budget_bytes());
    let got_first = deliveries(&mut first);
    let got_second = deliveries(&mut second);
    assert_eq!(got_first[0], (10, false));
    assert_eq!(got_second[0], (80, false));
    assert!(got_first.iter().all(|(id, _)| (9..=20).contains(id)));
    assert!(got_second.iter().all(|(id, _)| (79..=90).contains(id)));

    drop(first);
    fx.drain();
    assert!(
        fx.cached().gaps_in(80..=99).is_empty(),
        "the remaining viewer gets the whole share"
    );
}

#[test]
fn a_live_allowance_reduction_still_delivers_every_viewers_playhead() {
    let mut fx = Fixture::new(120, 10, 3);
    let mut sessions: Vec<_> = (0..3).map(|_| fx.session()).collect();
    for (session, playhead) in sessions.iter().zip([15, 55, 95]) {
        session.want(want(playhead, 0, 0, Forward));
    }
    fx.drain();
    assert_eq!(
        fx.source.cache.used_bytes(),
        300,
        "all playheads are cached"
    );
    fx.pool.set_allowance(200);
    fx.source.poke();
    fx.drain();
    assert!(
        !sessions[0].cached().contains(15),
        "the farthest playhead was evicted"
    );

    let decoded = fx.log.decoded().len();
    for (session, playhead) in sessions.iter_mut().zip([15, 55, 95]) {
        assert_eq!(
            deliveries(session),
            frames(&[playhead]),
            "viewer at {playhead}"
        );
        fx.drain();
    }
    assert!(fx.source.cache.used_bytes() <= 200);

    // A different viewer seeks. Frame 15 is already delivered, though it could not stay cached.
    sessions[1].want(want(65, 0, 0, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut sessions[1]), frames(&[65]));
    fx.drain();
    assert!(!fx.log.decoded()[decoded..].contains(&15));
}

#[test]
fn viewers_that_stopped_reading_never_hold_back_the_others() {
    // One frame of cache, six viewers: five frames wait for their viewers in their own slots.
    let mut fx = Fixture::new(120, 10, 1);
    let mut sessions: Vec<_> = (0..6).map(|_| fx.session()).collect();
    let playheads = [15, 35, 55, 75, 95, 115];
    for (session, playhead) in sessions.iter().zip(playheads) {
        session.want(want(playhead, 0, 0, Forward));
    }
    fx.drain();

    assert!(fx.source.cache.used_bytes() <= fx.source.cache.budget_bytes());
    let decoded = fx.log.decoded().len();
    let last = sessions.len() - 1;
    assert_eq!(
        deliveries(&mut sessions[last]),
        frames(&[115]),
        "the one reader gets its frame"
    );
    fx.drain();

    // The others had stopped reading; when they do read, nothing was lost, and nothing is decoded again.
    for (session, playhead) in sessions.iter_mut().zip(playheads).take(last) {
        assert_eq!(
            deliveries(session),
            frames(&[playhead]),
            "viewer at {playhead}"
        );
        fx.drain();
    }
    assert_eq!(fx.log.decoded().len(), decoded);
}

#[test]
fn a_viewer_with_every_slot_full_does_not_stop_decoding_for_another() {
    // Only 12 fits the cache. Decoding to 18 in the same group fills the stalled viewer's slots,
    // including frame 13, which the reader then seeks back to.
    let mut fx = Fixture::new(120, 10, 1);
    let mut stalled = fx.session();
    let mut reader = fx.session();
    stalled.want(want(12, 5, 0, Forward));
    reader.want(want(18, 0, 0, Forward));
    fx.drain();

    let decoded = fx.log.decoded().len();
    assert_eq!(deliveries(&mut reader), frames(&[18]));
    fx.drain();
    reader.want(want(13, 0, 0, Forward));
    fx.drain();
    assert_eq!(deliveries(&mut reader), frames(&[13]));
    fx.drain();

    let got = deliveries(&mut stalled);
    assert_eq!(got[0], (12, false));
    assert!(
        got.contains(&(13, false)),
        "the first viewer keeps its frame"
    );
    assert!(
        got.len() < 6,
        "a stalled reader cannot retain the whole window"
    );
    fx.drain();
    assert_eq!(
        fx.log.decoded().len(),
        decoded,
        "the stalled viewer's frames are not decoded again"
    );
}
