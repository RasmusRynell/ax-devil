//! Real-world 250-viewer scaling test modeled after a heavy multi-overlay recording (12 simultaneous overlay lanes):
//! verifies that 250 concurrent guests receive frame-exact video frames and matching overlay maps/samples for all 12
//! lanes while keeping OS thread count and decoder workers strictly bounded.

use crate::common;

use api_types::playback::{
    ClientMessage, Direction, LanePolicyWire, LaneStatusWire, ServerMessage, StickyWire,
};
use common::{Backend, Event, Viewer, fixture, luma};
use playback::DECODE_WORKERS;
use sessions::{
    CursorOptions,
    session::{Access, Command, Control, Reply},
};
use std::{
    collections::{BTreeSet, HashMap},
    path::PathBuf,
    time::{Duration, Instant},
};

const VIEWERS: usize = 250;
pub(super) const OVERLAY_LANES: usize = 12;

/// Reads a numeric field (e.g. `Threads:` or `VmRSS:`) from `/proc/self/status` on Linux.
pub(super) fn proc_status_value(prefix: &str) -> Option<usize> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    status
        .lines()
        .find_map(|line| line.strip_prefix(prefix))
        .and_then(|value| value.split_whitespace().next())
        .and_then(|value| value.parse().ok())
}

/// Reads the current process's OS thread count from `/proc/self/status` on Linux.
pub(super) fn os_thread_count() -> Option<usize> {
    proc_status_value("Threads:")
}

/// Generates 12 distinct MOT overlay files covering all 90 frames of `cfr_h264_gop10_bf2.mp4`.
pub(super) fn twelve_overlays(dir: &std::path::Path) -> Vec<PathBuf> {
    (0..OVERLAY_LANES)
        .map(|lane| {
            let path = dir.join(format!("overlay_{lane:02}.txt"));
            let mut body = String::new();
            for frame in 1..=90u32 {
                let x = 10 + (lane as u32) * 15 + frame;
                let y = 20 + (lane as u32) * 10;
                body.push_str(&format!("{frame},{lane},{x},{y},30,40,1,1,1\n"));
            }
            std::fs::write(&path, body).unwrap();
            path
        })
        .collect()
}

pub(super) async fn next_event(viewer: &mut Viewer) -> Event {
    match viewer.next().await {
        Event::Closed => panic!("playback socket closed during the scaling run"),
        Event::Message(ServerMessage::Error(err)) => panic!("playback failed: {err:?}"),
        event => event,
    }
}

/// Both the scaling test and the manual benchmark start with the owner's first frame and all lanes ready.
pub(super) async fn warm_overlays(owner: &mut Viewer, ticket: &str) {
    tokio::time::timeout(common::WAIT, async {
        owner.open(ticket, Some(0)).await;
        let opened = owner.opened().await;
        assert_eq!(opened.frame_count, 90);
        assert_eq!(opened.lanes.len(), OVERLAY_LANES);
        owner.want(0, 4, 0, Direction::Forward).await;
        let mut ready = BTreeSet::new();
        let mut first = false;
        while ready.len() < OVERLAY_LANES || !first {
            match next_event(owner).await {
                Event::Message(ServerMessage::LaneStatus {
                    lane,
                    status: LaneStatusWire::Ready { .. },
                }) => {
                    ready.insert(lane);
                }
                Event::Frame(frame) => {
                    if frame.layout != api_types::playback::LAYOUT_JPEG {
                        assert_eq!(frame.flat_luma(), luma(frame.sequence_id));
                    }
                    first |= frame.sequence_id == 0;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("owner frame and overlays did not arrive");
}

#[tokio::test]
async fn two_hundred_fifty_viewers_with_twelve_overlays_stay_frame_exact_and_bounded() {
    let backend = Backend::start().await;
    let overlays = twelve_overlays(backend.folder.path());
    let video = backend
        .add_with_overlays(&fixture("cfr_h264_gop10_bf2.mp4"), &overlays)
        .await;

    // Owner opens the video and warms all 12 overlay lanes (matching real sharing where the owner has the video open).
    let mut owner = backend.viewer().await;
    warm_overlays(&mut owner, &video.ticket()).await;

    // Start sharing in Watch mode and join 250 Guest seats.
    video
        .owner
        .command(Command::Control(Control::Share {
            access: Access::Watch,
        }))
        .unwrap();
    let link = video.owner.state().sharing.as_ref().unwrap().link.clone();

    let threads_before = os_thread_count();
    let started = Instant::now();

    let mut tickets = Vec::with_capacity(VIEWERS);
    let mut seats = Vec::with_capacity(VIEWERS);
    for _ in 0..VIEWERS {
        let seat = backend
            .state
            .sessions
            .join(&link, CursorOptions::default())
            .expect("250th guest seat must be admitted");
        let Ok(Reply::Ticket(ticket)) =
            seat.command(Command::RequestTicket(video.key.clone(), vec![]))
        else {
            panic!("guest must receive a playback ticket");
        };
        tickets.push(ticket.to_string());
        seats.push(seat);
    }

    // All 250 guests connect concurrently, open the stream, and verify frame 0 + all 12 overlays arrive exact.
    let mut tasks = tokio::task::JoinSet::new();
    let viewers = futures_util::future::join_all((0..VIEWERS).map(|_| backend.viewer())).await;
    for (mut viewer, ticket) in viewers.into_iter().zip(tickets) {
        tasks.spawn(async move {
            let t0 = Instant::now();
            viewer.open(&ticket, Some(0)).await;
            let info = viewer.opened().await;
            assert_eq!(info.frame_count, 90);
            assert_eq!(info.lanes.len(), OVERLAY_LANES);
            for lane in 0..OVERLAY_LANES as u16 {
                viewer
                    .send(&ClientMessage::LanePolicy {
                        lane,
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
            }
            viewer.want(0, 4, 0, Direction::Forward).await;

            let mut ready_lanes = BTreeSet::new();
            let mut frame0_exact = false;
            let mut mapped_lanes: HashMap<u16, u32> = HashMap::new();
            let mut sample0_sources = BTreeSet::new();

            let wait_res = tokio::time::timeout(Duration::from_secs(12), async {
                while ready_lanes.len() < OVERLAY_LANES
                    || !frame0_exact
                    || mapped_lanes.len() < OVERLAY_LANES
                    || sample0_sources.len() < OVERLAY_LANES
                {
                    match next_event(&mut viewer).await {
                        Event::Message(ServerMessage::LaneStatus {
                            lane,
                            status: LaneStatusWire::Ready { .. },
                        }) => {
                            ready_lanes.insert(lane);
                        }
                        Event::Frame(frame) => {
                            assert_eq!(
                                frame.flat_luma(),
                                luma(frame.sequence_id),
                                "frame {} pixels must match exact frame index",
                                frame.sequence_id
                            );
                            if frame.sequence_id == 0 {
                                frame0_exact = true;
                            }
                        }
                        Event::Map(map) => {
                            if map.first == 0
                                && let Some(&sample) = map.samples.first()
                            {
                                mapped_lanes.insert(map.lane, sample);
                            }
                        }
                        Event::Sample(sample) if sample.sample == 0 => {
                            sample0_sources.insert(sample.source);
                        }
                        _ => {}
                    }
                }
            })
            .await;
            assert!(
                wait_res.is_ok(),
                "guest timed out: ready_lanes={}/{OVERLAY_LANES}, frame0_exact={frame0_exact}, mapped_lanes={}/{OVERLAY_LANES}, sample0_sources={}/{OVERLAY_LANES}",
                ready_lanes.len(),
                mapped_lanes.len(),
                sample0_sources.len()
            );
            // Every lane's FrameMap for frame 0 must point to sample 0 (exact frame-to-overlay match).
            for lane in 0..OVERLAY_LANES as u16 {
                assert_eq!(
                    mapped_lanes.get(&lane),
                    Some(&0),
                    "lane {lane} frame 0 must map to sample 0"
                );
            }
            (viewer, t0.elapsed())
        });
    }

    let mut active_viewers = Vec::with_capacity(VIEWERS);
    let mut latencies = Vec::with_capacity(VIEWERS);
    while let Some(res) = tasks.join_next().await {
        let (viewer, elapsed) = res.expect("guest task must not panic");
        active_viewers.push(viewer);
        latencies.push(elapsed);
    }

    // Measure bounded OS thread count and decoder workers while ALL 250 viewers × 12 overlays are live.
    let threads_peak = os_thread_count();
    assert_eq!(
        backend.videos.registry().running_workers(),
        DECODE_WORKERS,
        "250 viewers on one video must still use only DECODE_WORKERS decoders"
    );
    if let (Some(before), Some(peak)) = (threads_before, threads_peak) {
        let growth = peak.saturating_sub(before);
        assert!(
            growth < 64,
            "250 viewers x 12 overlays must use bounded pools, not per-viewer threads (before={before}, peak={peak}, growth={growth})"
        );
    }

    latencies.sort();
    let max_latency = latencies.last().copied().unwrap_or(Duration::ZERO);
    assert!(
        max_latency < Duration::from_secs(15),
        "250-viewer burst latency too high: total={:?}, max={max_latency:?}",
        started.elapsed()
    );

    // Clean teardown: drop all 250 viewers and seats and confirm decoder workers return to 0.
    drop(active_viewers);
    drop(owner);
    drop(seats);
    backend.wait_for_workers(0).await;
}
