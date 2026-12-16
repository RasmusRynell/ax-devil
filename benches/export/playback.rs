//! Time the local viewer from open through receipt of decoded pictures and their overlay data.

use super::common::{Backend, Event};
use api_types::playback::{ClientMessage, Direction, LanePolicyWire, StickyWire};
use scene::MatchBasis;
use std::{collections::BTreeSet, fs, path::Path, time::Instant};

// The entire window must fit the test backend's 256 MiB video cache even at 4K.
const FRAMES: u32 = 16;

/// Each overlay is a distinct file. Count unique deliveries, not just messages.
pub(super) async fn run(dir: &Path) {
    for (width, height) in [(1920, 1080), (3840, 2160)] {
        let video = super::source(dir, width, height, FRAMES.into());
        let gt = super::boxes(dir, width, height, 100, FRAMES.into());
        for lanes in [0, 1, 4, 12] {
            let backend = Backend::start().await;
            let overlays: Vec<_> = (0..lanes)
                .map(|lane| {
                    let path = dir.join(format!("{width}-{lanes}-{lane}.txt"));
                    fs::copy(&gt, &path).unwrap();
                    (path, None, super::common::mot_options((width, height)))
                })
                .collect();
            let added = backend.add_with_handlers(&video, &overlays).await;
            let mut viewer = backend.viewer().await;
            let start = Instant::now();
            viewer.open(&added.ticket(), None).await;
            let opened = viewer.opened().await;
            assert_eq!(opened.frame_count, u64::from(FRAMES));
            let indexed = start.elapsed();
            for lane in 0..lanes {
                viewer
                    .send(&ClientMessage::LanePolicy {
                        lane,
                        revision: 1,
                        policy: LanePolicyWire {
                            basis: Some(MatchBasis::Frame),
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
            viewer.want(0, FRAMES - 1, 0, Direction::Forward).await;
            let mut pictures = BTreeSet::new();
            let mut samples = BTreeSet::new();
            let mut first = None;
            let mut bytes = 0;
            while pictures.len() < FRAMES as usize
                || samples.len() < FRAMES as usize * usize::from(lanes)
            {
                match viewer.next().await {
                    Event::Frame(frame) => {
                        assert!(frame.sequence_id < FRAMES.into());
                        assert!(pictures.insert(frame.sequence_id));
                        bytes += frame.planes.len();
                        if frame.sequence_id == 0 {
                            first = Some(start.elapsed());
                        }
                    }
                    Event::Sample(item) => {
                        assert_eq!(item.rows, 100);
                        assert!(item.source < lanes && item.sample < FRAMES.into());
                        assert!(samples.insert((item.source, item.sample)));
                    }
                    Event::Closed => panic!("viewer closed before the window arrived"),
                    _ => {}
                }
            }
            println!(
                "{width}x{height} {lanes:2} lanes: opened {indexed:.2?}, frame 0 {:.2?}, {FRAMES} frames and {} samples {:.2?}, {bytes} plane bytes",
                first.unwrap(),
                samples.len(),
                start.elapsed()
            );
        }
    }
}
