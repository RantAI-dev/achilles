//! Our code, not a port. For every received RTP packet of a publisher, the server time at which
//! the publisher's clock stood when the packet was captured.
//!
//! The result is that capture moment plus the shortest delay seen on the path from the publisher,
//! which is the same amount for every stream. So sound and picture of one capture moment get one
//! wallclock, whatever each of them took on the way, and no wallclock is later than the arrival of
//! its packet. The RTP timestamp the forwarder writes later does not enter.
//!
//! The calls, on one [`PublisherWallclock`] per publisher connection (a publisher that connects
//! again gets a new one):
//!
//! - [`add_stream`](PublisherWallclock::add_stream) when a stream is published, when a simulcast
//!   layer starts and when an SSRC changes; [`remove_stream`](PublisherWallclock::remove_stream)
//!   when it ends.
//! - [`on_sender_report`](PublisherWallclock::on_sender_report) for every sender report of every
//!   stream of the publisher, also of one nobody receives.
//! - [`wallclock_for`](PublisherWallclock::wallclock_for) once per received packet, before the
//!   packet is handed to the subscribers. All of them get the same result.
//!
//! What the caller must know:
//!
//! - A stream forwarded before its first report has arrival time. Until that report its sync is
//!   off by the delay it has above the fastest path.
//! - When the offset between the two clocks moves, sound and picture agree again once the
//!   transport has sent a new sender report for each of them.
//! - Never pass the transport a "now" older than the newest wallclock written to it, and use one
//!   base to turn [`MonoNanos`] into the time type of the transport.
//! - Map a packet of a resend stream back to its source stream before the call, and do not feed
//!   the reports of resend streams.
//! - A report that arrives while the RTP clock of its stream stands still is dropped by the next
//!   packet. The stream stays on arrival time until the report after that.
//! - When the publisher's clock moves by less than 1 s forward or 5 s back, that is not seen as a
//!   step: its streams disagree by that amount until each of them has sent a report, and then
//!   agree again. After a move back all results lag by that amount, and the lag shrinks by at most
//!   10 ms every 10 s.

use std::collections::BTreeMap;

use crate::forwarder::SenderReport;
use crate::packet::{MonoNanos, PacketInfo};
use crate::utils::ntp_time::NtpTime;

const SECOND: i64 = 1_000_000_000;
/// Arrival time over which the smallest margin is taken before the offset may rise.
const WINDOW: i64 = 10 * SECOND;
/// The most the offset rises per window: 1,000 ppm, far above the drift of a real clock.
const MAX_RAISE: i64 = 10_000_000;
/// How much more arrival time than RTP time may pass between two packets of a stream.
const MAX_STALL: i64 = SECOND;
/// A packet this much earlier than its capture moment has a wrong report, not a fast path.
const MIN_MARGIN: i64 = -SECOND;
/// A packet this much later has a report too old to count ticks from, or a wrong one.
const MAX_MARGIN: i64 = 10 * SECOND;
/// A report may lie this far below the offset. Less than above: delay only raises a sample.
const MAX_SAMPLE_BELOW: i64 = SECOND;
const MAX_SAMPLE_ABOVE: i64 = 5 * SECOND;
/// Three refused samples within this are a step of the publisher's clock. Streams differ in delay,
/// so they need not agree better.
const STEP_SPREAD: i64 = SECOND;

/// What was refused or given up.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counters {
    /// `add_stream` with a clock rate of 0.
    pub clock_rates_refused: u64,
    pub reports_refused: u64,
    /// Arrival ran ahead of the RTP time: the sender stopped its RTP clock or the path stalled.
    pub anchors_dropped_by_stall: u64,
    /// The report placed a capture moment over 1 s after the arrival of its packet, or at a time
    /// that does not fit the clock.
    pub anchors_dropped_by_margin: u64,
    /// The packet arrived over 10 s after its capture moment as the report places it.
    pub anchors_dropped_by_age: u64,
    /// Three reports in a row agreed that the publisher's clock has stepped.
    pub offset_steps: u64,
    pub packets_of_unknown_ssrc: u64,
}

/// The newest accepted sender report of a stream.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Anchor {
    /// The publisher's NTP time in nanoseconds.
    pub ntp: i64,
    pub rtp: u32,
}

/// The newest in-order packet of a stream.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LastPacket {
    pub rtp: u32,
    pub arrival: MonoNanos,
    /// What it got. `None` once the publisher's clock has stepped: a value from before the step is
    /// no floor for one after it.
    pub result: Option<MonoNanos>,
}

#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamState {
    pub clock_rate: u32,
    pub anchor: Option<Anchor>,
    pub last: Option<LastPacket>,
    pub floor: Option<MonoNanos>,
}

impl StreamState {
    fn set_anchor(&mut self, anchor: Anchor) {
        // Its packets had arrival time until now, and report time is earlier: no step back.
        if self.anchor.is_none() {
            self.floor = self.last.and_then(|last| last.result);
        }
        self.anchor = Some(anchor);
    }

    fn drop_anchor(&mut self) {
        self.anchor = None;
        self.floor = None;
    }

    fn has_stalled(&self, rtp: u32, arrival: MonoNanos) -> bool {
        self.last.is_some_and(|last| {
            let by_rtp = ticks_to_nanoseconds(rtp, last.rtp, self.clock_rate);
            let by_arrival = arrival.saturating_sub(last.arrival);
            by_arrival.saturating_sub(by_rtp) > MAX_STALL
        })
    }

    fn apply_floor(&mut self, mapped: MonoNanos) -> MonoNanos {
        self.floor = self.floor.filter(|floor| mapped < *floor);
        self.floor.unwrap_or(mapped)
    }
}

#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub start: MonoNanos,
    pub smallest_margin: i64,
}

#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WallclockState {
    pub offset: Option<i64>,
    pub streams: BTreeMap<u32, StreamState>,
    pub window: Option<Window>,
    pub refused_samples: Vec<i64>,
    pub counters: Counters,
}

/// Places the capture moments of all streams of one publisher on the server's clock.
#[derive(Debug, Clone, Default)]
pub struct PublisherWallclock {
    /// Server time minus the publisher's NTP time.
    offset: Option<i64>,
    streams: BTreeMap<u32, StreamState>,
    window: Option<Window>,
    /// `at - ntp` of the newest reports refused since the last accepted one.
    refused_samples: Vec<i64>,
    counters: Counters,
}

impl PublisherWallclock {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// A stream that exists is replaced and starts without a report. A clock rate of 0 is refused
    /// and changes no stream.
    pub fn add_stream(&mut self, ssrc: u32, clock_rate: u32) {
        if clock_rate == 0 {
            count(&mut self.counters.clock_rates_refused);
            return;
        }
        let stream = StreamState {
            clock_rate,
            anchor: None,
            last: None,
            floor: None,
        };
        self.streams.insert(ssrc, stream);
    }

    pub fn remove_stream(&mut self, ssrc: u32) {
        self.streams.remove(&ssrc);
    }

    /// `false`: the report was refused.
    pub fn on_sender_report(&mut self, ssrc: u32, report: &SenderReport) -> bool {
        let accepted = self.accept_report(ssrc, report);
        if !accepted {
            count(&mut self.counters.reports_refused);
        }
        accepted
    }

    fn accept_report(&mut self, ssrc: u32, report: &SenderReport) -> bool {
        let Some(stream) = self.streams.get_mut(&ssrc) else {
            return false;
        };
        if report.ntp_timestamp == 0 {
            return false;
        }
        let anchor = Anchor {
            ntp: NtpTime(report.ntp_timestamp).duration(),
            rtp: report.rtp_timestamp,
        };
        let Some(sample) = report.at.checked_sub(anchor.ntp) else {
            return false;
        };

        let Some(offset) = self.offset else {
            let early = match stream.last {
                Some(last) => {
                    match margin(anchor, stream.clock_rate, sample, last.rtp, last.arrival) {
                        Some(margin) if margin >= MIN_MARGIN => margin.min(0),
                        _ => return false,
                    }
                }
                None => 0,
            };
            self.offset = Some(sample.saturating_add(early));
            stream.set_anchor(anchor);
            return true;
        };

        let above = sample.saturating_sub(offset);
        if (-MAX_SAMPLE_BELOW..=MAX_SAMPLE_ABOVE).contains(&above) {
            self.refused_samples.clear();
            self.offset = Some(offset.min(sample));
        } else if let Some(stepped) = self.step_with(sample) {
            self.step_to(stepped);
        } else {
            return false;
        }
        if let Some(stream) = self.streams.get_mut(&ssrc) {
            stream.set_anchor(anchor);
        }
        true
    }

    /// The offset after a step, when `sample` is the third refused one in a row that says so. The
    /// smallest had the shortest way.
    fn step_with(&mut self, sample: i64) -> Option<i64> {
        self.refused_samples.push(sample);
        if self.refused_samples.len() < 3 {
            return None;
        }
        let smallest = self.refused_samples.iter().copied().min()?;
        let largest = self.refused_samples.iter().copied().max()?;
        if largest.saturating_sub(smallest) <= STEP_SPREAD {
            return Some(smallest);
        }
        self.refused_samples.remove(0);
        None
    }

    /// The publisher's clock has stepped, so no report from before places a packet any more.
    fn step_to(&mut self, offset: i64) {
        self.offset = Some(offset);
        self.window = None;
        self.refused_samples.clear();
        for stream in self.streams.values_mut() {
            stream.drop_anchor();
            if let Some(last) = &mut stream.last {
                last.result = None;
            }
        }
        count(&mut self.counters.offset_steps);
    }

    /// The wallclock to hand over with `packet`. Never later than its arrival.
    #[must_use]
    pub fn wallclock_for(&mut self, packet: &PacketInfo<'_>) -> MonoNanos {
        let arrival = packet.arrival;
        let rtp = low_half(packet.ext_timestamp);
        let in_order = !packet.is_out_of_order;
        let Some(stream) = self.streams.get_mut(&packet.ssrc) else {
            count(&mut self.counters.packets_of_unknown_ssrc);
            return arrival;
        };

        if in_order && stream.anchor.is_some() && stream.has_stalled(rtp, arrival) {
            stream.drop_anchor();
            count(&mut self.counters.anchors_dropped_by_stall);
        }

        let mut result = arrival;
        if let Some((anchor, offset)) = stream.anchor.zip(self.offset) {
            match margin(anchor, stream.clock_rate, offset, rtp, arrival) {
                Some(margin) if (MIN_MARGIN..=MAX_MARGIN).contains(&margin) => {
                    if in_order {
                        let (offset, margin) = follow(&mut self.window, offset, margin, arrival);
                        self.offset = Some(offset);
                        result = arrival.saturating_sub(margin);
                        result = stream.apply_floor(result).min(arrival);
                    } else {
                        self.offset = Some(offset.saturating_add(margin.min(0)));
                        result = arrival.saturating_sub(margin.max(0));
                    }
                }
                // One late packet says nothing about the report of its stream.
                _ if !in_order => {}
                Some(margin) if margin > MAX_MARGIN => {
                    stream.drop_anchor();
                    count(&mut self.counters.anchors_dropped_by_age);
                }
                _ => {
                    stream.drop_anchor();
                    count(&mut self.counters.anchors_dropped_by_margin);
                }
            }
        }

        if in_order {
            stream.last = Some(LastPacket {
                rtp,
                arrival,
                result: Some(result),
            });
        }
        result
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> WallclockState {
        WallclockState {
            offset: self.offset,
            streams: self.streams.clone(),
            window: self.window,
            refused_samples: self.refused_samples.clone(),
            counters: self.counters,
        }
    }
}

/// How much later than its capture moment a packet arrived. `None` when a time does not fit.
fn margin(
    anchor: Anchor,
    clock_rate: u32,
    offset: i64,
    rtp: u32,
    arrival: MonoNanos,
) -> Option<i64> {
    let capture = anchor
        .ntp
        .checked_add(ticks_to_nanoseconds(rtp, anchor.rtp, clock_rate))?;
    arrival.checked_sub(capture.checked_add(offset)?)
}

/// Moves the offset after the publisher's clock: up at the end of a window, down at once when the
/// packet would lie in the future. Returns the offset and the margin the packet has under it.
fn follow(window: &mut Option<Window>, offset: i64, margin: i64, arrival: MonoNanos) -> (i64, i64) {
    let ended = window.take_if(|window| arrival.saturating_sub(window.start) > WINDOW);
    let raise = ended.map_or(0, |window| window.smallest_margin.min(MAX_RAISE));
    let margin = margin.saturating_sub(raise);
    let offset = offset.saturating_add(raise).saturating_add(margin.min(0));
    let margin = margin.max(0);

    let window = window.get_or_insert(Window {
        start: arrival,
        smallest_margin: margin,
    });
    window.smallest_margin = window.smallest_margin.min(margin);
    (offset, margin)
}

/// From `earlier` to `rtp`, by the shorter way around the 32 bits.
fn ticks_to_nanoseconds(rtp: u32, earlier: u32, clock_rate: u32) -> i64 {
    // At most 2^31 * 10^9, which fits. `add_stream` lets no rate of 0 in.
    i64::from(rtp.wrapping_sub(earlier).cast_signed())
        .saturating_mul(SECOND)
        .checked_div(i64::from(clock_rate))
        .unwrap_or(0)
}

fn low_half(value: u64) -> u32 {
    #[expect(
        clippy::cast_possible_truncation,
        reason = "packets and reports may count wraps differently, only the 32 bits are common"
    )]
    let low = value as u32;
    low
}

fn count(counter: &mut u64) {
    *counter = counter.saturating_add(1);
}

#[cfg(test)]
#[path = "wallclock_tests.rs"]
mod tests;
