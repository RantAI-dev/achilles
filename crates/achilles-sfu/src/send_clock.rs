// Copyright 2023 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Rust port of pkg/sfu/rtpstats/rtpstats_sender.go:367, 496-643, 839-863 and
// rtpstats_base.go:33-34, 283-293, 450-492 at LiveKit v1.14.1 (8a74bad9), and of
// utils/rtputil/rtpconverter.go of github.com/livekit/protocol
// v1.56.1-0.20261215180639-74479d5d92ba. Changed: translated to Rust; differences D-7, D-8,
// D-19.

//! Which RTP timestamp an outgoing stream should have by now, from the time and the timestamp of
//! its first packet. One per subscribed track.
//!
//! Left out: every other number `RTPStatsSender` keeps, and `Seed`, which moves a session to
//! another node.

use crate::forwarder::SenderReport;
use crate::packet::MonoNanos;

// rtpstats_base.go:33-34
const FIRST_PACKET_TIME_ADJUST_WINDOW: MonoNanos = 120_000_000_000;
const FIRST_PACKET_TIME_ADJUST_THRESHOLD: MonoNanos = 15_000_000_000;

// rtpconverter.go:19-22
/// Converts between nanoseconds and RTP ticks: `ts` nanoseconds are `rtp` ticks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RtpConverter {
    ts: u64,
    rtp: u64,
}

impl RtpConverter {
    // rtpconverter.go:24-34, NewRTPConverter
    fn new(clock_rate: u32) -> Self {
        let mut ts = 1_000_000_000_u64;
        let mut rtp = u64::from(clock_rate);
        for i in [10, 3, 2] {
            while ts.is_multiple_of(i) && rtp.is_multiple_of(i) {
                ts = ts.checked_div(i).unwrap_or(ts);
                rtp = rtp.checked_div(i).unwrap_or(rtp);
            }
        }
        Self { ts, rtp }
    }

    // rtpconverter.go:44-49
    fn to_duration_ext(self, rtp_ext_ticks: u64) -> MonoNanos {
        // a remote SDP can negotiate a clock rate of 0
        rtp_ext_ticks
            .wrapping_mul(self.ts)
            .checked_div(self.rtp)
            .unwrap_or(0)
            .cast_signed()
    }

    // rtpconverter.go:55-57
    /// The product wraps as an `int64`, and the division cuts towards zero.
    fn to_rtp_ext(self, duration: MonoNanos) -> u64 {
        duration
            .wrapping_mul(self.rtp.cast_signed())
            .checked_div(self.ts.cast_signed())
            .unwrap_or(0)
            .cast_unsigned()
    }
}

/// The three values `GetExpectedRTPTimestamp` reads and what moves them. The engine owns it, tells
/// it about the packets it sent and hands it to the forwarder.
#[derive(Debug, Clone)]
pub struct SendClock {
    clock_rate: u32,
    rtp_converter: RtpConverter,
    /// `startTime`, `firstTime`, `extStartSN` and `extStartTS`. Go has them as 0 before the first
    /// packet.
    first: Option<First>,
}

#[derive(Debug, Clone, Copy)]
struct First {
    start_time: MonoNanos,
    /// `None` until a packet in order went out, where Go has 0. No timestamp is expected before that.
    first_time: Option<MonoNanos>,
    ext_start_sn: u64,
    ext_start_ts: u64,
}

/// What `RTPStatsSender.Update` is told about a packet and this port reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SentPacket {
    /// The arrival of a packet that is passed on (`downtrack.go:1229`), the time now for one the
    /// server makes (`:1314`, `:1419`, `:2034`, `:2919`).
    pub time: MonoNanos,
    pub ext_sequence_number: u64,
    pub ext_timestamp: u64,
    /// `false` for a packet that is padding only.
    pub has_payload: bool,
    pub is_out_of_order: bool,
}

/// The fields of the Go struct this port keeps.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SendClockDebugState {
    pub clock_rate: u32,
    pub start_time: Option<MonoNanos>,
    pub first_time: Option<MonoNanos>,
    pub ext_start_ts: Option<u64>,
}

impl Default for SendClock {
    fn default() -> Self {
        Self::new()
    }
}

impl SendClock {
    #[must_use]
    pub fn new() -> Self {
        Self {
            clock_rate: 0,
            rtp_converter: RtpConverter::new(0),
            first: None,
        }
    }

    // rtpstats_base.go:283-293, SetClockRate
    /// Go calls it when the codec is known and again when it changes (`downtrack.go:616` and
    /// `:722`). The first packet stays the first one.
    pub fn set_clock_rate(&mut self, clock_rate: u32) {
        self.clock_rate = clock_rate;
        self.rtp_converter = RtpConverter::new(clock_rate);
    }

    // rtpstats_sender.go:496-643, the part of Update these values depend on
    /// Every packet that goes out, padding too, in the order they are sent. `now` is what Go reads
    /// from its clock. The clock rate has to be set before.
    pub fn on_packet(&mut self, now: MonoNanos, packet: &SentPacket) {
        if self.clock_rate == 0 {
            return;
        }
        if self.first.is_none() && !packet.has_payload {
            // do not start on a padding only packet
            return;
        }

        let first = self.first.get_or_insert(First {
            start_time: now,
            first_time: None,
            ext_start_sn: packet.ext_sequence_number,
            ext_start_ts: packet.ext_timestamp,
        });
        if !packet.is_out_of_order && first.first_time.is_none() {
            // do not set first packet time if packet is out-of-order,
            // as first packet time is used to calculate expected time stamp,
            // using an out-of-order packet would skew that.
            first.first_time = Some(packet.time);
        }

        // Go asks this only for a packet that is not ahead of the highest one, and none before the
        // start is.
        if packet.ext_sequence_number < first.ext_start_sn {
            if !packet.has_payload {
                // do not start on a padding only packet
                return;
            }
            first.ext_start_sn = packet.ext_sequence_number;
        }
        first.ext_start_ts = first.ext_start_ts.min(packet.ext_timestamp);
    }

    // rtpstats_sender.go:839-849 and rtpstats_base.go:450-492, MaybeAdjustFirstPacketTime
    /// The publisher's sender report for the layer that is forwarded, with the offset the forwarder
    /// gives for it (`downtrack.go:2947-2963`). For two minutes after the start it can move the
    /// time of the first packet back, for a first packet that was late.
    pub fn maybe_adjust_first_packet_time(
        &mut self,
        now: MonoNanos,
        publisher_sr_data: &SenderReport,
        ts_offset: u64,
    ) {
        if self.clock_rate == 0 {
            return;
        }
        let Some(first) = &mut self.first else {
            return;
        };
        if now.wrapping_sub(first.start_time) > FIRST_PACKET_TIME_ADJUST_WINDOW {
            return;
        }

        // for some time after the start, adjust time of first packet.
        // Helps improve accuracy of expected timestamp calculation.
        // Adjusting only one way, i. e. if the first sample experienced
        // abnormal delay (maybe due to pacing or maybe due to queuing
        // in some network element along the way), push back first time
        // to an earlier instance.
        let time_since_receive = now.wrapping_sub(publisher_sr_data.at_adjusted);
        let ext_now_ts = publisher_sr_data
            .rtp_timestamp_ext
            .wrapping_sub(ts_offset)
            .wrapping_add(self.rtp_converter.to_rtp_ext(time_since_receive));
        let samples_diff = ext_now_ts.wrapping_sub(first.ext_start_ts);
        if samples_diff.cast_signed() < 0 {
            // out-of-order, skip
            return;
        }

        let samples_duration = self.rtp_converter.to_duration_ext(samples_diff);
        let first_time = now.wrapping_sub(samples_duration);
        // Go goes on with 0 when there is no time yet, and changes nothing then either: every time
        // of its clock is far later than that.
        let Some(old_first_time) = first.first_time else {
            return;
        };
        let adjustment = old_first_time.wrapping_sub(first_time);

        if first_time < old_first_time && adjustment <= FIRST_PACKET_TIME_ADJUST_THRESHOLD {
            first.first_time = Some(first_time);
        }
    }

    // rtpstats_sender.go:851-863, GetExpectedRTPTimestamp
    /// `None` is Go's error "uninitialized".
    #[must_use]
    pub fn expected_rtp_timestamp(&self, at: MonoNanos) -> Option<u64> {
        if self.clock_rate == 0 {
            return None;
        }
        let first = self.first?;

        let time_diff = at.wrapping_sub(first.first_time?);
        Some(
            first
                .ext_start_ts
                .wrapping_add(self.rtp_converter.to_rtp_ext(time_diff)),
        )
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> SendClockDebugState {
        SendClockDebugState {
            clock_rate: self.clock_rate,
            start_time: self.first.map(|first| first.start_time),
            first_time: self.first.and_then(|first| first.first_time),
            ext_start_ts: self.first.map(|first| first.ext_start_ts),
        }
    }
}

#[cfg(test)]
#[path = "send_clock_tests.rs"]
mod tests;
