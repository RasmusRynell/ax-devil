//! One video track in one RTSP connection. Estimates never become clock references.

use std::time::{Duration, SystemTime};
use tokio::time::Instant;

use super::packet::ntp_to_unix;
use crate::live::{CaptureSource, CaptureTime};

const GAP: Duration = Duration::from_secs(10);
const REPORT_AGE: Duration = Duration::from_secs(30);

struct Anchor {
    ticks: u32,
    time: CaptureTime,
    received: Instant,
}

impl Anchor {
    fn new(ticks: u32, time: CaptureTime) -> Self {
        Self {
            ticks,
            time,
            received: Instant::now(),
        }
    }

    fn estimate(&self, ticks: u32, rate: u32, lifetime: Duration) -> Option<CaptureTime> {
        // B-frames can precede the anchor, including across the 32-bit wrap.
        let delta = i64::from(ticks.wrapping_sub(self.ticks) as i32);
        let nanos = (delta * 1_000_000_000).checked_div(i64::from(rate))?;
        if self.received.elapsed() > lifetime
            || Duration::from_nanos(nanos.unsigned_abs()) > lifetime
        {
            return None;
        }
        self.time.0.checked_add(nanos).map(CaptureTime)
    }

    fn disagrees(&self, ticks: u32, rate: u32, time: CaptureTime) -> bool {
        self.estimate(ticks, rate, REPORT_AGE)
            .is_none_or(|expected| expected.0.abs_diff(time.0) > 1_000_000_000)
    }
}

#[derive(Default)]
pub(super) struct VideoClock {
    sender: Option<u32>,
    extension: Option<Anchor>,
    report: Option<Anchor>,
}

impl VideoClock {
    pub(super) fn report(&mut self, sender: u32, ticks: u32, ntp: u64, rate: u32) {
        if self.sender.is_some_and(|id| id != sender) {
            return;
        }
        let time = ntp_to_unix((ntp >> 32) as u32, ntp as u32);
        // RFC 3550 allows uptime or zero instead of UTC. Use the host only to
        // reject implausible dates, never to timestamp a frame.
        let Ok(now) = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH) else {
            return;
        };
        if ntp == 0
            || now
                .as_secs()
                .abs_diff(time.0.div_euclid(1_000_000_000) as u64)
                > 86_400
        {
            return;
        }
        self.sender = Some(sender);
        // Don't jump to a contradictory report. Require another reference after a reset.
        if self
            .report
            .as_ref()
            .is_some_and(|a| a.received.elapsed() <= REPORT_AGE && a.disagrees(ticks, rate, time))
        {
            self.report = None;
            return;
        }
        if self
            .extension
            .as_ref()
            .is_some_and(|a| a.received.elapsed() <= GAP && a.disagrees(ticks, rate, time))
        {
            self.report = None;
            return;
        }
        self.report = Some(Anchor::new(ticks, time));
    }

    pub(super) fn resolve(
        &mut self,
        sender: u32,
        ticks: u32,
        rate: u32,
        direct: Option<CaptureTime>,
    ) -> Option<(CaptureTime, CaptureSource)> {
        if self.sender != Some(sender) {
            *self = Self {
                sender: Some(sender),
                ..Self::default()
            };
        }
        if let Some(time) = direct {
            if self
                .report
                .as_ref()
                .is_some_and(|a| a.disagrees(ticks, rate, time))
            {
                self.report = None;
            }
            self.extension = Some(Anchor::new(ticks, time));
            return Some((time, CaptureSource::Extension));
        }
        if let Some(time) = self
            .extension
            .as_ref()
            .and_then(|a| a.estimate(ticks, rate, GAP))
        {
            return Some((time, CaptureSource::Extrapolated));
        }
        let time = self.report.as_ref()?.estimate(ticks, rate, REPORT_AGE);
        if time.is_none() {
            self.report = None;
            self.extension = None;
        }
        time.map(|time| (time, CaptureSource::SenderReport))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn gaps_prefer_nearby_capture_times_even_across_wrap_and_reordering() {
        let mut clock = VideoClock::default();
        let secs = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let report = (secs + 2_208_988_800) << 32;
        let time = secs as i64 * 1_000_000_000;
        clock.report(1, 0, 0, 90000);
        assert_eq!(clock.resolve(1, 0, 90000, None), None);
        clock.report(1, 0, report, 90000);
        let direct = CaptureTime(time - 20_000_000);
        assert_eq!(
            clock.resolve(1, 0, 90000, Some(direct)),
            Some((direct, CaptureSource::Extension))
        );
        assert_eq!(
            clock.resolve(1, 900, 90000, None),
            Some((CaptureTime(time - 10_000_000), CaptureSource::Extrapolated))
        );
        assert_eq!(
            clock.resolve(1, 0u32.wrapping_sub(900), 90000, None),
            Some((CaptureTime(time - 30_000_000), CaptureSource::Extrapolated))
        );
        // A jump in media time and a stale reference independently end extrapolation.
        assert_eq!(
            clock.resolve(1, 990_000, 90000, None),
            Some((
                CaptureTime(time + 11_000_000_000),
                CaptureSource::SenderReport
            ))
        );
        tokio::time::advance(Duration::from_secs(11)).await;
        clock.report(2, 400, report, 90000);
        assert_eq!(
            clock.resolve(1, 0, 90000, None),
            Some((CaptureTime(time), CaptureSource::SenderReport))
        );
        tokio::time::advance(Duration::from_secs(20)).await;
        assert_eq!(clock.resolve(1, 0, 90000, None), None);
        clock.report(1, 0, report, 90000);
        clock.report(1, 0, report + (2 << 32), 90000);
        assert_eq!(clock.resolve(1, 0, 90000, None), None);
        clock.report(1, 0, report, 90000);
        assert_eq!(clock.resolve(2, 0, 90000, None), None);
    }
}
