//! Manual release benchmarks for shared playback with 12 overlay lanes or independent viewers.
//! Use `INDEP_BENCH_WEBCODECS=1` for compressed packets on an H.264 recording of at least 2,201 frames.

use crate::common::{Backend, Event, fixture};
use crate::scale_250::{OVERLAY_LANES, os_thread_count, proc_status_value, twelve_overlays};
use api_types::playback::{
    ClientMessage, Direction, LanePolicyWire, LaneStatusWire, ServerMessage, StickyWire,
};
use ax_devil::access::{ConnectionGate, Limits, Policy};
use sessions::{
    CursorOptions,
    session::{Access, Command, Control, Reply},
};
use std::{collections::BTreeSet, io::Write, path::PathBuf, sync::Arc, time::Instant};

/// Real-world remote-sharing (`Policy::Shared` JPEG + 12 simultaneous overlays) scaling benchmark across viewer counts.
/// Run with `scripts/isolated scripts/cargo test --locked --release --test it scale_bench::scale_bench -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "manual release scaling benchmark"]
async fn scale_bench() {
    let counts: Vec<usize> = std::env::var("SCALE_BENCH_COUNTS")
        .ok()
        .map(|s| {
            s.split(',')
                .filter_map(|part| part.trim().parse().ok())
                .collect()
        })
        .filter(|v: &Vec<usize>| !v.is_empty())
        .unwrap_or_else(|| vec![1, 2, 10, 50, 250]);

    let mut out = String::from(
        "\n=== ax-devil real-world sharing benchmark (Policy::Shared JPEG + 12 overlays) ===\n\
         viewers | join+tkt | burst_all | p50_1st | p99_1st | 10f_play | eff_fps | agg_fps | threads | rss_mib\n\
         --------+----------+-----------+---------+---------+----------+---------+---------+---------+--------\n",
    );

    for &n in &counts {
        let backend = Backend::start_with(
            false,
            ax_devil::plugins::Plugins::fixed(handlers::Handlers::built_in()),
            |state| {
                state.policy = Arc::new(Policy::shared(None));
                // All viewers reach the server through one loopback address.
                state.gate = Arc::new(ConnectionGate::new(Limits::behind_proxy()));
            },
        )
        .await;
        let overlays = twelve_overlays(backend.folder.path());
        let video = backend
            .add_with_overlays(&fixture("cfr_h264_gop10_bf2.mp4"), &overlays)
            .await;

        let mut owner = backend.viewer().await;
        owner.open(&video.ticket(), Some(0)).await;
        let _ = owner.opened().await;
        owner.want(0, 4, 0, Direction::Forward).await;
        let mut ready = BTreeSet::new();
        let mut got0 = false;
        while ready.len() < OVERLAY_LANES || !got0 {
            match owner.next().await {
                Event::Message(ServerMessage::LaneStatus {
                    lane,
                    status: LaneStatusWire::Ready { .. },
                }) => {
                    ready.insert(lane);
                }
                Event::Frame(f) if f.sequence_id == 0 => got0 = true,
                _ => {}
            }
        }

        video
            .owner
            .command(Command::Control(Control::Share {
                access: Access::Watch,
            }))
            .unwrap();
        let link = video.owner.state().sharing.as_ref().unwrap().link.clone();

        let t_join = Instant::now();
        let mut tickets = Vec::with_capacity(n);
        let mut seats = Vec::with_capacity(n);
        for _ in 0..n {
            let seat = backend
                .state
                .sessions
                .join(&link, CursorOptions::default())
                .expect("seat admitted");
            let Ok(Reply::Ticket(ticket)) =
                seat.command(Command::RequestTicket(video.key.clone(), vec![]))
            else {
                panic!("ticket");
            };
            tickets.push(ticket.to_string());
            seats.push(seat);
        }
        let join_ms = t_join.elapsed().as_secs_f64() * 1000.0;

        let t_burst = Instant::now();
        let viewers = futures_util::future::join_all((0..n).map(|_| backend.viewer())).await;
        let mut tasks = tokio::task::JoinSet::new();
        for (mut viewer, ticket) in viewers.into_iter().zip(tickets) {
            tasks.spawn(async move {
                let t0 = Instant::now();
                viewer.open(&ticket, Some(0)).await;
                let _ = viewer.opened().await;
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
                let mut frame0 = false;
                let mut mapped = BTreeSet::new();
                let mut samples = BTreeSet::new();
                while ready_lanes.len() < OVERLAY_LANES
                    || !frame0
                    || mapped.len() < OVERLAY_LANES
                    || samples.len() < OVERLAY_LANES
                {
                    match viewer.next().await {
                        Event::Message(ServerMessage::LaneStatus {
                            lane,
                            status: LaneStatusWire::Ready { .. },
                        }) => {
                            ready_lanes.insert(lane);
                        }
                        Event::Frame(f) if f.sequence_id == 0 => frame0 = true,
                        Event::Map(m) if m.first == 0 => {
                            mapped.insert(m.lane);
                        }
                        Event::Sample(s) if s.sample == 0 => {
                            samples.insert(s.source);
                        }
                        Event::Closed => panic!("closed early"),
                        _ => {}
                    }
                }
                (viewer, t0.elapsed().as_secs_f64() * 1000.0)
            });
        }
        let mut active = Vec::with_capacity(n);
        let mut first_ms = Vec::with_capacity(n);
        while let Some(res) = tasks.join_next().await {
            let (viewer, ms) = res.expect("guest task");
            active.push(viewer);
            first_ms.push(ms);
        }
        let burst_ms = t_burst.elapsed().as_secs_f64() * 1000.0;
        first_ms.sort_by(f64::total_cmp);
        let p50 = first_ms[first_ms.len() / 2];
        let p99 = first_ms[(first_ms.len() * 99) / 100];

        let mut presenter_view = (*video.owner.state().presenter).clone();
        let intent = playback::ClockIntent {
            frame: 10,
            playing: true,
            speed_centi: 100,
            at_us: backend.state.sessions.now_us(),
        };
        for v in presenter_view.viewers.values_mut() {
            v.clock = Some(intent);
        }
        video.owner.view(presenter_view, 2).expect("presenter play");

        let t_play = Instant::now();
        let mut play_tasks = tokio::task::JoinSet::new();
        for mut viewer in active {
            play_tasks.spawn(async move {
                viewer.want(10, 9, 0, Direction::Forward).await;
                let mut got_frames = BTreeSet::new();
                while got_frames.len() < 10 {
                    if let Event::Frame(f) = viewer.next().await
                        && (10..20).contains(&f.sequence_id)
                    {
                        got_frames.insert(f.sequence_id);
                    }
                }
                viewer
            });
        }
        let mut done = Vec::with_capacity(n);
        while let Some(res) = play_tasks.join_next().await {
            done.push(res.expect("play task"));
        }
        let play_s = t_play.elapsed().as_secs_f64();
        let eff_fps = 10.0 / play_s;
        let agg_fps = (10 * n) as f64 / play_s;

        let threads = os_thread_count().unwrap_or(0);
        let rss_mib = proc_status_value("VmRSS:").unwrap_or(0) as f64 / 1024.0;

        out.push_str(&format!(
            "{n:>7} | {join_ms:>6.1}ms | {burst_ms:>7.1}ms | {p50:>5.1}ms | {p99:>5.1}ms | {:>6.1}ms | {eff_fps:>7.1} | {agg_fps:>7.0} | {threads:>7} | {rss_mib:>6.1}\n",
            play_s * 1000.0
        ));

        drop(done);
        drop(owner);
        drop(seats);
        backend.wait_for_workers(0).await;
    }

    let _ = std::io::stderr().write_all(out.as_bytes());
}

/// Real-world independent-viewer benchmark on a real video passed via `AX_DEVIL_BENCH_VIDEO`.
/// Measures 100 frames each and mid-GOP seeks, using the requested transport throughout.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "real-video independent playback benchmark; set AX_DEVIL_BENCH_VIDEO=/path/to/video"]
async fn independent_real_video_bench() {
    let video_path = std::env::var("AX_DEVIL_BENCH_VIDEO")
        .expect("set AX_DEVIL_BENCH_VIDEO to a real video file path");
    let counts: Vec<usize> = std::env::var("INDEP_BENCH_COUNTS")
        .ok()
        .map(|s| {
            s.split(',')
                .filter_map(|part| part.trim().parse().ok())
                .collect()
        })
        .filter(|v: &Vec<usize>| !v.is_empty())
        .unwrap_or_else(|| vec![1, 3]);
    let use_webcodecs = std::env::var("INDEP_BENCH_WEBCODECS").ok().as_deref() == Some("1");
    let mode = if use_webcodecs {
        "H.264 packets"
    } else {
        "JPEG"
    };
    let mut out = format!(
        "\n=== Independent viewers real-video benchmark (Policy::Shared {mode}) ===\n\
         viewers | open_ms | 100f_ms | eff_fps | max_gap | seek_ms | mb_per_s\n\
         --------+---------+---------+---------+---------+---------+---------\n",
    );

    for &n in &counts {
        let backend = Backend::start_with(
            false,
            ax_devil::plugins::Plugins::fixed(handlers::Handlers::built_in()),
            |state| {
                state.policy = Arc::new(Policy::shared(None));
                // All viewers reach the server through one loopback address.
                state.gate = Arc::new(ConnectionGate::new(Limits::behind_proxy()));
            },
        )
        .await;
        let path = PathBuf::from(&video_path);
        let video = backend.add_with_overlays(&path, &[]).await;

        video
            .owner
            .command(Command::Control(Control::Share {
                access: Access::Explore,
            }))
            .unwrap();
        let link = video.owner.state().sharing.as_ref().unwrap().link.clone();

        let mut tickets = Vec::with_capacity(n);
        let mut seats = Vec::with_capacity(n);
        for _ in 0..n {
            let seat = backend
                .state
                .sessions
                .join(&link, CursorOptions::default())
                .expect("seat admitted");
            seat.view((*seat.state().presenter).clone(), 1)
                .expect("explore own view");
            let Ok(Reply::Ticket(ticket)) =
                seat.command(Command::RequestTicket(video.key.clone(), vec![]))
            else {
                panic!("ticket");
            };
            tickets.push(ticket.to_string());
            seats.push(seat);
        }

        let starts = [100u64, 800, 1600, 350, 1100, 1850, 600, 1350, 2100];
        let t_open = Instant::now();
        let viewers = futures_util::future::join_all((0..n).map(|_| backend.viewer())).await;
        let mut open_tasks = tokio::task::JoinSet::new();
        for (idx, (mut viewer, ticket)) in viewers.into_iter().zip(tickets).enumerate() {
            let start = starts[idx % starts.len()];
            open_tasks.spawn(async move {
                if use_webcodecs {
                    viewer
                        .open_webcodecs(&ticket, Some(start), Some(vec!["h264".into()]))
                        .await;
                } else {
                    viewer.open(&ticket, Some(start)).await;
                }
                let opened = viewer.opened().await;
                assert_eq!(
                    opened.encoded.is_some(),
                    use_webcodecs,
                    "unexpected transport"
                );
                assert!(
                    opened.frame_count > 2200,
                    "use a recording with at least 2,201 frames"
                );
                viewer.want(start, 50, 8, Direction::Forward).await;
                let mut early = BTreeSet::new();
                loop {
                    match viewer.next().await {
                        Event::Frame(_) if use_webcodecs => panic!("unexpected JPEG fallback"),
                        Event::Frame(f) => {
                            if f.sequence_id == start {
                                break;
                            }
                            if (start + 1..start + 101).contains(&f.sequence_id) {
                                early.insert(f.sequence_id);
                            }
                        }
                        Event::EncodedPacket(p) => {
                            if p.sequence_id == start {
                                break;
                            }
                            if (start + 1..start + 101).contains(&p.sequence_id) {
                                early.insert(p.sequence_id);
                            }
                        }
                        _ => {}
                    }
                }
                (idx, start, viewer, early)
            });
        }
        let mut active = Vec::with_capacity(n);
        while let Some(res) = open_tasks.join_next().await {
            active.push(res.expect("open task"));
        }
        let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

        let t_play = Instant::now();
        let mut play_tasks = tokio::task::JoinSet::new();
        for (idx, start, mut viewer, mut got) in active {
            play_tasks.spawn(async move {
                let mut bytes = 0usize;
                let mut last_at = Instant::now();
                let mut max_gap_ms = 0.0f64;
                let mut playhead = start + 1;
                while got.contains(&playhead) && playhead < start + 100 {
                    playhead += 1;
                }
                viewer.want(playhead, 50, 8, Direction::Forward).await;
                while got.len() < 100 {
                    let received = match viewer.next().await {
                        Event::Frame(_) if use_webcodecs => panic!("unexpected JPEG fallback"),
                        Event::Frame(f) => Some((f.sequence_id, f.planes.len())),
                        Event::EncodedPacket(p) => Some((p.sequence_id, p.data.len())),
                        _ => None,
                    };
                    if let Some((seq, len)) = received
                        && (start + 1..start + 101).contains(&seq)
                        && got.insert(seq)
                    {
                        let gap = last_at.elapsed().as_secs_f64() * 1000.0;
                        if gap > max_gap_ms {
                            max_gap_ms = gap;
                        }
                        last_at = Instant::now();
                        bytes += len;
                        while got.contains(&playhead) && playhead < start + 100 {
                            playhead += 1;
                            viewer.want(playhead, 50, 8, Direction::Forward).await;
                        }
                    }
                }
                (idx, viewer, bytes, max_gap_ms)
            });
        }
        let mut after_play = Vec::with_capacity(n);
        let mut total_bytes = 0usize;
        let mut worst_gap_ms = 0.0f64;
        while let Some(res) = play_tasks.join_next().await {
            let (idx, viewer, bytes, gap) = res.expect("play task");
            total_bytes += bytes;
            if gap > worst_gap_ms {
                worst_gap_ms = gap;
            }
            after_play.push((idx, viewer));
        }
        let play_s = t_play.elapsed().as_secs_f64();
        let eff_fps = 100.0 / play_s;
        let mb_per_s = (total_bytes as f64 / (1024.0 * 1024.0)) / play_s;

        let seek_targets = [450u64, 1200, 1950, 700, 1450, 2200, 200, 950, 1700];
        let t_seek = Instant::now();
        let mut seek_tasks = tokio::task::JoinSet::new();
        for (idx, mut viewer) in after_play {
            let target = seek_targets[idx % seek_targets.len()];
            seek_tasks.spawn(async move {
                viewer.want(target, 50, 8, Direction::Forward).await;
                loop {
                    match viewer.next().await {
                        Event::Frame(_) if use_webcodecs => panic!("unexpected JPEG fallback"),
                        Event::Frame(f) if f.sequence_id == target => break,
                        Event::EncodedPacket(p) if p.sequence_id == target => break,
                        _ => {}
                    }
                }
                viewer
            });
        }
        let mut done = Vec::with_capacity(n);
        while let Some(res) = seek_tasks.join_next().await {
            done.push(res.expect("seek task"));
        }
        let seek_ms = t_seek.elapsed().as_secs_f64() * 1000.0;

        out.push_str(&format!(
            "{n:>7} | {open_ms:>5.0}ms | {:>5.0}ms | {eff_fps:>7.1} | {worst_gap_ms:>5.0}ms | {seek_ms:>5.0}ms | {mb_per_s:>8.1}\n",
            play_s * 1000.0
        ));

        drop(done);
        drop(seats);
        backend.wait_for_workers(0).await;
    }

    let _ = std::io::stderr().write_all(out.as_bytes());
}
