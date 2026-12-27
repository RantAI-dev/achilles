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
// Rust port of pkg/sfu/rtpmunger.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences D-6, D-7, D-11.

//! Rewriting of RTP sequence numbers and timestamps, so a dropped packet, a change of source or
//! padding leaves no gap at the receiver.
//!
//! Not ported: `FilterRTX` (str0m answers resend requests), `GetState` (it only moves a session to
//! another node; [`RtpMunger::debug_state`] has the same fields) and `DebugInfo`, which
//! `debug_state` replaces.

use std::fmt;

use crate::packet::PacketInfo;
use crate::utils::rangemap::{RangeMap, RangeMapState};

// rtpmunger.go:28-33
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SequenceNumberOrdering {
    #[default]
    Contiguous,
    OutOfOrder,
    Gap,
    Duplicate,
}

// rtpmunger.go:35-37
const RTX_GATE_WINDOW: u64 = 2000;

// downtrack.go:83-86
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    OutOfOrderSequenceNumberCacheMiss,
    PaddingOnlyPacket,
    DuplicatePacket,
    PaddingNotOnFrameBoundary,
    /// A padding count too large to serve (D-6). Nothing has changed.
    Invalid,
}

impl Error {
    /// The ordering Go returns beside this error from `UpdateAndGetSnTs`.
    #[must_use]
    pub fn sn_ordering(self) -> Option<SequenceNumberOrdering> {
        match self {
            Self::OutOfOrderSequenceNumberCacheMiss => Some(SequenceNumberOrdering::OutOfOrder),
            Self::PaddingOnlyPacket => Some(SequenceNumberOrdering::Contiguous),
            Self::DuplicatePacket => Some(SequenceNumberOrdering::Duplicate),
            Self::PaddingNotOnFrameBoundary | Self::Invalid => None,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::OutOfOrderSequenceNumberCacheMiss => {
                "out-of-order sequence number not found in cache"
            }
            Self::PaddingOnlyPacket => "padding only packet that need not be forwarded",
            Self::DuplicatePacket => "duplicate packet",
            Self::PaddingNotOnFrameBoundary => "padding cannot send on non-frame boundary",
            Self::Invalid => "invalid",
        })
    }
}

impl std::error::Error for Error {}

// rtpmunger.go:39-43
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TranslationParamsRtp {
    pub sn_ordering: SequenceNumberOrdering,
    pub ext_sequence_number: u64,
    pub ext_timestamp: u64,
    /// The number to give the transport, see [`RtpMunger::wire_sequence_number`].
    pub wire_sequence_number: u64,
}

// rtpmunger.go:45-48
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SnTs {
    pub ext_sequence_number: u64,
    pub ext_timestamp: u64,
}

/// What `SeedState` takes over, the fields of `livekit.RTPMungerState`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RtpMungerSeed {
    pub ext_last_sequence_number: u64,
    pub ext_second_last_sequence_number: u64,
    pub ext_last_timestamp: u64,
    pub ext_second_last_timestamp: u64,
    pub last_marker: bool,
    pub second_last_marker: bool,
}

/// One count per warning or error Go logs here, all for states that should not happen.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counters {
    /// "last outgoing sequence number mismatch"
    pub last_sn_mismatch: u64,
    /// "cannot roll back on drop"
    pub cannot_roll_back: u64,
    /// "could not exclude range"
    pub exclude_range: u64,
    /// "unexpected packet ordering"
    pub unexpected_ordering: u64,
    /// "could not get sequence number offset"
    pub sn_offset: u64,
}

/// Every field of the Go struct and the counters, for the parity cases.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtpMungerState {
    pub ext_highest_incoming_sn: u64,
    pub sn_range_map: RangeMapState<u64>,
    pub ext_last_sn: u64,
    pub ext_second_last_sn: u64,
    pub sn_offset: u64,
    pub ext_last_ts: u64,
    pub ext_second_last_ts: u64,
    pub ts_offset: u64,
    pub last_marker: bool,
    pub second_last_marker: bool,
    pub ext_rtx_gate_sn: u64,
    pub is_in_rtx_gate_region: bool,
    pub counters: Counters,
}

// rtpmunger.go:52-71
#[derive(Debug, Clone)]
pub struct RtpMunger {
    counters: Counters,

    ext_highest_incoming_sn: u64,
    sn_range_map: RangeMap<u64>,

    ext_last_sn: u64,
    ext_second_last_sn: u64,
    sn_offset: u64,

    ext_last_ts: u64,
    ext_second_last_ts: u64,
    ts_offset: u64,

    last_marker: bool,
    second_last_marker: bool,

    ext_rtx_gate_sn: u64,
    is_in_rtx_gate_region: bool,

    // D-11, not in Go. Set by the first outgoing number and never changed after it.
    wire_base: Option<u64>,
}

impl Default for RtpMunger {
    fn default() -> Self {
        Self::new()
    }
}

impl RtpMunger {
    // rtpmunger.go:73-78
    #[must_use]
    pub fn new() -> Self {
        Self {
            counters: Counters::default(),
            ext_highest_incoming_sn: 0,
            sn_range_map: RangeMap::new(100),
            ext_last_sn: 0,
            ext_second_last_sn: 0,
            sn_offset: 0,
            ext_last_ts: 0,
            ext_second_last_ts: 0,
            ts_offset: 0,
            last_marker: false,
            second_last_marker: false,
            ext_rtx_gate_sn: 0,
            is_in_rtx_gate_region: false,
            wire_base: None,
        }
    }

    // rtpmunger.go:105-107
    #[must_use]
    pub fn get_ext_last_timestamp(&self) -> u64 {
        self.ext_last_ts
    }

    // rtpmunger.go:109-111
    #[must_use]
    pub fn get_ts_offset(&self) -> u64 {
        self.ts_offset
    }

    // rtpmunger.go:113-120
    pub fn seed_state(&mut self, state: &RtpMungerSeed) {
        self.ext_last_sn = state.ext_last_sequence_number;
        self.ext_second_last_sn = state.ext_second_last_sequence_number;
        self.ext_last_ts = state.ext_last_timestamp;
        self.ext_second_last_ts = state.ext_second_last_timestamp;
        self.last_marker = state.last_marker;
        self.second_last_marker = state.second_last_marker;
    }

    // rtpmunger.go:122-133
    pub fn set_last_sn_ts(&mut self, pkt: &PacketInfo<'_>) {
        self.ext_highest_incoming_sn = pkt.ext_sequence_number.wrapping_sub(1);

        self.ext_last_sn = pkt.ext_sequence_number;
        self.ext_second_last_sn = self.ext_last_sn.wrapping_sub(1);
        self.sn_range_map
            .clear_and_reset_value(pkt.ext_sequence_number, 0);
        self.update_sn_offset();

        self.ext_last_ts = pkt.ext_timestamp;
        self.ext_second_last_ts = pkt.ext_timestamp;
        self.ts_offset = 0;
    }

    // rtpmunger.go:135-142
    pub fn update_sn_ts_offsets(&mut self, pkt: &PacketInfo<'_>, sn_adjust: u64, ts_adjust: u64) {
        self.ext_highest_incoming_sn = pkt.ext_sequence_number.wrapping_sub(1);

        self.sn_range_map.clear_and_reset_value(
            pkt.ext_sequence_number,
            pkt.ext_sequence_number
                .wrapping_sub(self.ext_last_sn)
                .wrapping_sub(sn_adjust),
        );
        self.update_sn_offset();

        self.ts_offset = pkt
            .ext_timestamp
            .wrapping_sub(self.ext_last_ts)
            .wrapping_sub(ts_adjust);
    }

    // rtpmunger.go:144-169
    pub fn packet_dropped(&mut self, pkt: &PacketInfo<'_>) {
        if self.ext_highest_incoming_sn != pkt.ext_sequence_number {
            return;
        }

        if let Ok(sn_offset) = self.sn_range_map.get_value(pkt.ext_sequence_number) {
            let out_sn = pkt.ext_sequence_number.wrapping_sub(sn_offset);
            if out_sn != self.ext_last_sn {
                count(&mut self.counters.last_sn_mismatch);
            }
        }
        if self.ext_last_sn == self.ext_second_last_sn {
            count(&mut self.counters.cannot_roll_back);
        }

        self.exclude_highest_incoming_sn();

        self.ext_last_sn = self.ext_second_last_sn;
        self.update_sn_offset();

        self.ext_last_ts = self.ext_second_last_ts;
        self.last_marker = self.second_last_marker;
    }

    // rtpmunger.go:171-262
    pub fn update_and_get_sn_ts(
        &mut self,
        pkt: &PacketInfo<'_>,
        marker: bool,
    ) -> Result<TranslationParamsRtp, Error> {
        let diff = pkt
            .ext_sequence_number
            .wrapping_sub(self.ext_highest_incoming_sn)
            .cast_signed();
        if (diff == 1 && !pkt.payload.is_empty()) || diff > 1 {
            // in-order - either contiguous packet with payload OR packet following a gap, may or may not have payload
            self.ext_highest_incoming_sn = pkt.ext_sequence_number;

            let ordering = if diff > 1 {
                SequenceNumberOrdering::Gap
            } else {
                SequenceNumberOrdering::Contiguous
            };

            let ext_munged_sn = pkt.ext_sequence_number.wrapping_sub(self.sn_offset);
            let ext_munged_ts = pkt.ext_timestamp.wrapping_sub(self.ts_offset);

            self.ext_second_last_sn = self.ext_last_sn;
            self.ext_last_sn = ext_munged_sn;
            self.ext_second_last_ts = self.ext_last_ts;
            self.ext_last_ts = ext_munged_ts;
            self.second_last_marker = self.last_marker;
            self.last_marker = marker;

            if pkt.is_key_frame {
                self.ext_rtx_gate_sn = ext_munged_sn;
                self.is_in_rtx_gate_region = true;
            }

            if self.is_in_rtx_gate_region
                && ext_munged_sn.wrapping_sub(self.ext_rtx_gate_sn) > RTX_GATE_WINDOW
            {
                self.is_in_rtx_gate_region = false;
            }

            return Ok(self.translated(ordering, ext_munged_sn, ext_munged_ts));
        }

        if diff < 0 {
            // out-of-order, look up sequence number offset cache
            let Ok(sn_offset) = self.sn_range_map.get_value(pkt.ext_sequence_number) else {
                return Err(Error::OutOfOrderSequenceNumberCacheMiss);
            };

            let ext_sequence_number = pkt.ext_sequence_number.wrapping_sub(sn_offset);
            if ext_sequence_number == self.ext_last_sn {
                return Err(Error::DuplicatePacket);
            }
            if ext_sequence_number > self.ext_last_sn {
                // should not happen, just being paranoid
                count(&mut self.counters.unexpected_ordering);
                return Err(Error::OutOfOrderSequenceNumberCacheMiss);
            }

            let ext_timestamp = pkt.ext_timestamp.wrapping_sub(self.ts_offset);
            return Ok(self.translated(
                SequenceNumberOrdering::OutOfOrder,
                ext_sequence_number,
                ext_timestamp,
            ));
        }

        // if padding only packet, can be dropped and sequence number adjusted, if contiguous
        if diff == 1 {
            self.ext_highest_incoming_sn = pkt.ext_sequence_number;

            self.exclude_highest_incoming_sn();

            self.update_sn_offset();

            return Err(Error::PaddingOnlyPacket);
        }

        // can get duplicate packet due to FEC
        Err(Error::DuplicatePacket)
    }

    // rtpmunger.go:279-344
    pub fn update_and_get_padding_sn_ts(
        &mut self,
        num: usize,
        clock_rate: u32,
        frame_rate: u32,
        force_marker: bool,
        ext_rtp_timestamp: u64,
    ) -> Result<Vec<SnTs>, Error> {
        if num == 0 {
            return Ok(Vec::new());
        }

        let mut use_last_ts_for_first = false;
        let mut ts_offset = 0;
        if !self.last_marker {
            if !force_marker {
                return Err(Error::PaddingNotOnFrameBoundary);
            }

            // if forcing frame end, use timestamp of latest received frame for the first one
            use_last_ts_for_first = true;
            ts_offset = 1;
        }

        let mut ext_last_sn = self.ext_last_sn;
        let mut ext_last_ts = self.ext_last_ts;
        let mut vals = Vec::new();
        vals.try_reserve_exact(num).map_err(|_| Error::Invalid)?;
        for i in 0..num {
            ext_last_sn = ext_last_sn.wrapping_add(1);

            let ext_timestamp = if frame_rate == 0 || (use_last_ts_for_first && i == 0) {
                self.ext_last_ts
            } else {
                #[expect(
                    clippy::cast_possible_truncation,
                    reason = "Go truncates to uint32 here"
                )]
                let frames = i.wrapping_add(1).wrapping_sub(ts_offset) as u32;
                // all of this is uint32 in Go, and frame_rate is not zero here
                let ticks = frames
                    .wrapping_mul(clock_rate)
                    .wrapping_add(frame_rate)
                    .wrapping_sub(1)
                    .checked_div(frame_rate)
                    .unwrap_or_default();
                let mut ets = ext_rtp_timestamp.wrapping_add(u64::from(ticks));
                if ets.wrapping_sub(ext_last_ts).cast_signed() <= 0 {
                    ets = ext_last_ts.wrapping_add(1);
                }
                ext_last_ts = ets;
                ets
            };
            vals.push(SnTs {
                ext_sequence_number: ext_last_sn,
                ext_timestamp,
            });
        }

        if let Some(first) = vals.first() {
            self.fix_wire_base(first.ext_sequence_number);
        }

        self.ext_second_last_sn = ext_last_sn.wrapping_sub(1);
        self.ext_last_sn = ext_last_sn;
        self.sn_range_map.dec_value(
            self.ext_highest_incoming_sn,
            u64::try_from(num).unwrap_or(u64::MAX),
        );
        self.update_sn_offset();

        // the one before the last of this run, or the last timestamp sent before a run of one
        self.ext_second_last_ts = vals
            .iter()
            .rev()
            .nth(1)
            .map_or(self.ext_last_ts, |v| v.ext_timestamp);
        self.ts_offset = self
            .ts_offset
            .wrapping_sub(ext_last_ts.wrapping_sub(self.ext_last_ts));
        self.ext_last_ts = ext_last_ts;

        self.second_last_marker = self.last_marker;
        if force_marker {
            self.last_marker = true;
        }

        Ok(vals)
    }

    // rtpmunger.go:346-348
    #[must_use]
    pub fn is_on_frame_boundary(&self) -> bool {
        self.last_marker
    }

    // rtpmunger.go:350-356
    fn update_sn_offset(&mut self) {
        let sn_offset = self
            .sn_range_map
            .get_value(self.ext_highest_incoming_sn.wrapping_add(1));
        if sn_offset.is_err() {
            count(&mut self.counters.sn_offset);
        }
        // Go stores the zero it gets with the error.
        self.sn_offset = sn_offset.unwrap_or(0);
    }

    // rtpmunger.go:160-162 and 247-249
    fn exclude_highest_incoming_sn(&mut self) {
        let sn = self.ext_highest_incoming_sn;
        if self
            .sn_range_map
            .exclude_range(sn, sn.wrapping_add(1))
            .is_err()
        {
            count(&mut self.counters.exclude_range);
        }
    }

    /// The number to give the transport for an outgoing extended number (difference D-11): the
    /// same number minus the multiple of 65,536 the first outgoing one had. The low 16 bits stay,
    /// and the first one is below 65,536, so the transport starts with a rollover count of zero.
    /// Padding takes its numbers from here, [`SnTs`] has only Go's two.
    ///
    /// A number from before that multiple has no rollover count to sit in, so it gets its low 16
    /// bits alone. The packet is still answered as Go answers it. LiveKit's forwarder resets the
    /// munger before it forwards, and the range map then refuses such a late packet.
    #[must_use]
    pub fn wire_sequence_number(&self, ext_sequence_number: u64) -> u64 {
        let base = self.wire_base.unwrap_or(ext_sequence_number & !0xFFFF);
        let since_base = ext_sequence_number.wrapping_sub(base);
        // signed, so a number that counted on over the wrap of u64 is still after the base
        if since_base.cast_signed() < 0 {
            ext_sequence_number & 0xFFFF
        } else {
            since_base
        }
    }

    fn fix_wire_base(&mut self, first_outgoing: u64) {
        self.wire_base.get_or_insert(first_outgoing & !0xFFFF);
    }

    fn translated(
        &mut self,
        sn_ordering: SequenceNumberOrdering,
        ext_sequence_number: u64,
        ext_timestamp: u64,
    ) -> TranslationParamsRtp {
        self.fix_wire_base(ext_sequence_number);
        TranslationParamsRtp {
            sn_ordering,
            ext_sequence_number,
            ext_timestamp,
            wire_sequence_number: self.wire_sequence_number(ext_sequence_number),
        }
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> RtpMungerState {
        RtpMungerState {
            ext_highest_incoming_sn: self.ext_highest_incoming_sn,
            sn_range_map: self.sn_range_map.debug_state(),
            ext_last_sn: self.ext_last_sn,
            ext_second_last_sn: self.ext_second_last_sn,
            sn_offset: self.sn_offset,
            ext_last_ts: self.ext_last_ts,
            ext_second_last_ts: self.ext_second_last_ts,
            ts_offset: self.ts_offset,
            last_marker: self.last_marker,
            second_last_marker: self.second_last_marker,
            ext_rtx_gate_sn: self.ext_rtx_gate_sn,
            is_in_rtx_gate_region: self.is_in_rtx_gate_region,
            counters: self.counters,
        }
    }
}

fn count(counter: &mut u64) {
    *counter = counter.saturating_add(1);
}

#[cfg(test)]
mod edge_tests;
#[cfg(test)]
mod tests;
