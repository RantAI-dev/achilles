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

// Rust port of pkg/sfu/forwarder.go:55-58, 67-70 and 1891-2167 at LiveKit v1.14.1 (8a74bad9).
// Changed: translated to Rust; differences D-6, D-7, D-8.

//! A change of source: which outgoing sequence number and timestamp the first packet of another
//! stream gets, so the subscriber sees one stream that goes on.

use super::{Forwarder, RESUME_BEHIND_HIGH_THRESHOLD_SECONDS, VideoLayerMode};
use crate::buffer::INVALID_LAYER_SPATIAL;
use crate::packet::{MonoNanos, PacketInfo};
use crate::send_clock::SendClock;
use crate::utils::ntp_time::NtpTime;

// forwarder.go:57
const LAYER_SWITCH_BEHIND_THRESHOLD_SECONDS: f64 = 0.05; // 50ms

/// Why a packet is no point to switch at. The caller drops the packet and waits for a later one, so
/// nobody outside the forwarder sees it, except [`Self::NoSuchReferenceLayer`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SwitchError {
    // forwarder.go:67-70
    SkipStartOnOutOfOrderPacket,
    SwitchPointTooFarBehind,
    // forwarder.go:1893, 1903 and 1906
    InvalidLayer,
    UnavailableLayerRef,
    UnavailableLayerTarget,
    /// Not in Go, which keeps the number and uses it as an index in a later call, `:792` (D-6).
    /// Nothing has changed.
    NoSuchReferenceLayer,
}

impl Forwarder {
    /// Whether `ref_infos` has this layer.
    pub(super) fn has_ref_info(&self, layer: i32) -> bool {
        usize::try_from(layer).is_ok_and(|layer| layer < self.ref_infos.len())
    }

    // forwarder.go:1891-1919
    pub(super) fn get_ref_layer_rtp_timestamp(
        &self,
        ts: u32,
        ref_layer: i32,
        target_layer: i32,
    ) -> Result<u32, SwitchError> {
        let ref_info = |layer: i32| {
            usize::try_from(layer)
                .ok()
                .and_then(|layer| self.ref_infos.get(layer))
                .ok_or(SwitchError::InvalidLayer)
        };
        let info_ref = ref_info(ref_layer)?;
        let info_target = ref_info(target_layer)?;

        if ref_layer == target_layer
            || self.ref_video_layer_mode == VideoLayerMode::MultipleSpatialLayersPerStream
        {
            return Ok(ts);
        }

        let sr_ref = info_ref
            .sender_report
            .filter(|report| report.ntp_timestamp != 0)
            .ok_or(SwitchError::UnavailableLayerRef)?;
        let sr_target = info_target
            .sender_report
            .filter(|report| report.ntp_timestamp != 0)
            .ok_or(SwitchError::UnavailableLayerTarget)?;

        let ntp_diff = NtpTime(sr_ref.ntp_timestamp).since(NtpTime(sr_target.ntp_timestamp));
        // the product wraps as an int64, and the division cuts towards zero
        let rtp_diff = ntp_diff.wrapping_mul(i64::from(self.clock_rate)) / 1_000_000_000;

        // calculate other layer's time stamp at the same time as ref layer's NTP time
        let normalized_other_ts = sr_target
            .rtp_timestamp
            .wrapping_add(low_half(rtp_diff.cast_unsigned()));

        // now both layers' time stamp refer to the same NTP time and the diff is the offset between the layers
        let offset = sr_ref.rtp_timestamp.wrapping_sub(normalized_other_ts);

        Ok(ts.wrapping_add(offset))
    }

    // forwarder.go:1921-2167
    /// Returns whether the stream starts with this packet, which Go also reports beside an error.
    /// An error leaves what was changed up to it, as in Go.
    pub(super) fn process_source_switch(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        layer: i32,
        now: MonoNanos,
        clock: &SendClock,
    ) -> (bool, Result<(), SwitchError>) {
        let mut starting = false;
        if !self.started {
            if ext_pkt.is_out_of_order {
                return (starting, Err(SwitchError::SkipStartOnOutOfOrderPacket));
            }

            if !self.has_ref_info(layer) {
                return (starting, Err(SwitchError::NoSuchReferenceLayer));
            }

            self.started = true;
            self.reference_layer_spatial = layer;
            self.rtp_munger.set_last_sn_ts(ext_pkt);
            self.codec_munger.set_last(ext_pkt);
            starting = true;
            return (starting, Ok(()));
        } else if self.reference_layer_spatial == INVALID_LAYER_SPATIAL {
            if ext_pkt.is_out_of_order {
                return (starting, Err(SwitchError::SkipStartOnOutOfOrderPacket));
            }

            if !self.has_ref_info(layer) {
                return (starting, Err(SwitchError::NoSuchReferenceLayer));
            }

            self.reference_layer_spatial = layer;
            self.codec_munger.set_last(ext_pkt);

            if self.start_pending {
                self.start_pending = false;
                starting = true;
            }
        }

        // Compute how much time passed between the previous forwarded packet
        // and the current incoming (to be forwarded) packet and calculate
        // timestamp offset on source change.
        //
        // There are three timestamps to consider here
        //   1. extLastTS -> timestamp of last sent packet
        //   2. extRefTS -> timestamp of this packet (after munging) calculated using feed's RTCP sender report
        //   3. extExpectedTS -> expected timestamp of this packet calculated based on elapsed time since first packet
        // Ideally, extRefTS and extExpectedTS should be very close and extLastTS should be before both of those.
        // But, cases like muting/unmuting, clock vagaries, pacing, etc. make them not satisfy those conditions always.
        let ext_last_ts = self.rtp_munger.get_ext_last_timestamp();
        let mut ext_expected_ts = ext_last_ts;
        let mut ext_ref_ts = ext_last_ts;
        let mut ref_ts = low_half(ext_ref_ts);
        if !self.skip_reference_ts {
            // error out if refTS is not available. It can happen when there is no sender report
            // for the layer being switched to. Can especially happen at the start of the track when layer switches are
            // potentially happening very quickly. Erroring out and waiting for a layer for which a sender report has been
            // received will calculate a better offset, but may result in initial adaptation to take a bit longer depending
            // on how often publisher/remote side sends RTCP sender report.
            ref_ts = match self.get_ref_layer_rtp_timestamp(
                low_half(ext_pkt.ext_timestamp),
                self.reference_layer_spatial,
                layer,
            ) {
                Ok(ref_ts) => ref_ts,
                Err(error) => return (starting, Err(error)),
            };

            // adjust refTS to current packet's timestamp mapped to that of reference layer's.
            // Without a reference layer (skipReferenceTS), refTS is the last outgoing timestamp,
            // which is already on the downtrack's timeline and needs no offset.
            //
            // The dummy start offset is applied modulo 2^32, before the cycles are restored from
            // extLastTS. Adding it in 64 bits lets a borrow (negative offset) or a carry (positive offset)
            // reach the upper half of extRefTS, and the wrap correction below only compares the lower 32
            // bits, so it cannot undo it: extRefTS would end up 2^32 below (or above) the right value.
            // With a negative offset that rejects every switch point as too far behind until the
            // reference layer's 32-bit timestamp climbs past |dummyStartTSOffset|, which can take hours.
            ref_ts = low_half(u64::from(ref_ts).wrapping_add(self.dummy_start_ts_offset));
        }
        ext_ref_ts = (ext_ref_ts & 0xFFFF_FFFF_0000_0000).wrapping_add(u64::from(ref_ts));
        let last_ts = low_half(ext_last_ts);
        if ref_ts.wrapping_sub(last_ts) < 1 << 31 && ref_ts < last_ts {
            ext_ref_ts = ext_ref_ts.wrapping_add(1 << 32);
        }
        if last_ts.wrapping_sub(ref_ts) < 1 << 31 && last_ts < ref_ts && ext_ref_ts >= 1 << 32 {
            ext_ref_ts = ext_ref_ts.wrapping_sub(1 << 32);
        }

        if let Some(ts_ext) = clock.expected_rtp_timestamp(now) {
            ext_expected_ts = ts_ext;
            if self.last_reference_payload_type == -1 {
                if !self.skip_reference_ts {
                    self.dummy_start_ts_offset = ext_expected_ts.wrapping_sub(u64::from(ref_ts));
                }
                ext_ref_ts = ext_expected_ts;
            }
        } else if let Some(pre_start_time) = self.pre_start_time {
            let time_since_first = now.wrapping_sub(pre_start_time);
            // the product wraps as an int64, after about 28 hours at 90 kHz
            let rtp_diff = (time_since_first.wrapping_mul(i64::from(self.clock_rate))
                / 1_000_000_000)
                .cast_unsigned();
            ext_expected_ts = self.ext_first_ts.wrapping_add(rtp_diff);
            if self.dummy_start_ts_offset == 0 {
                if !self.skip_reference_ts {
                    self.dummy_start_ts_offset = ext_expected_ts.wrapping_sub(u64::from(ref_ts));
                }
                ext_ref_ts = ext_expected_ts;
            }
        }

        let mut ext_next_ts;
        if self.last_ssrc == 0 {
            // If resuming (e. g. on unmute), keep next timestamp close to expected timestamp.
            //
            // Rationale:
            // Case 1: If mute is implemented via something like stopping a track and resuming it on unmute,
            // the RTP timestamp may not have jumped across mute valley. In this case, old timestamp
            // should not be used.
            //
            // Case 2: OTOH, something like pacing may be adding latency in the publisher path (even if
            // the timestamps incremented correctly across the mute valley). In this case, reference
            // timestamp should be used as things will catch up to real time when channel capacity
            // increases and pacer starts sending at faster rate.
            //
            // But, the challenge is distinguishing between the two cases. As a compromise, the difference
            // between extExpectedTS and extRefTS is thresholded. Difference below the threshold is treated as Case 2
            // and above as Case 1.
            //
            // In the event of extRefTS > extExpectedTS, use extRefTS.
            // Ideally, extRefTS should not be ahead of extExpectedTS, but extExpectedTS uses the first packet's
            // wall clock time. So, if the first packet experienced abmormal latency, it is possible
            // for extRefTS > extExpectedTS
            let diff_seconds = self.seconds_between(ext_expected_ts, ext_ref_ts);
            // The second limit could be due to incoming time stamp lagging a lot, like an unpause of
            // the track. Go only logs a reference that is ahead (SwitchAheadThresholdSeconds).
            let is_too_far_behind = diff_seconds >= 0.0
                && ((self.resume_behind_threshold > 0.0
                    && diff_seconds > self.resume_behind_threshold)
                    || diff_seconds > RESUME_BEHIND_HIGH_THRESHOLD_SECONDS);
            ext_next_ts = if is_too_far_behind {
                ext_expected_ts
            } else {
                ext_ref_ts
            };
            self.resume_behind_threshold = 0.0;
        } else {
            // switching between layers, check if extRefTS is too far behind the last sent
            let diff_seconds = self.seconds_between(ext_ref_ts, ext_last_ts);
            if diff_seconds < 0.0 {
                if diff_seconds.abs() > LAYER_SWITCH_BEHIND_THRESHOLD_SECONDS {
                    // this could be due to pacer trickling out this layer. Error out and wait for a more opportune time.
                    // AVSYNC-TODO: Consider some forcing function to do the switch
                    // (like "have waited for too long for layer switch, nothing available, switch to whatever is available" kind of condition).
                    return (starting, Err(SwitchError::SwitchPointTooFarBehind));
                }

                // use a nominal increase to ensure that timestamp is always moving forward
                ext_next_ts = ext_last_ts.wrapping_add(1);
            } else {
                ext_next_ts = ext_ref_ts;
            }
        }

        if ext_next_ts.wrapping_sub(ext_last_ts).cast_signed() <= 0 {
            // nominal increase
            ext_next_ts = ext_last_ts.wrapping_add(1);
        }

        self.rtp_munger
            .update_sn_ts_offsets(ext_pkt, 1, ext_next_ts.wrapping_sub(ext_last_ts));
        self.codec_munger.update_offsets(ext_pkt);
        (starting, Ok(()))
    }

    // `float64(int64(a-b)) / float64(f.clockRate)`. Without a clock rate it is infinite or not a
    // number, as in Go.
    fn seconds_between(&self, a: u64, b: u64) -> f64 {
        a.wrapping_sub(b).cast_signed() as f64 / f64::from(self.clock_rate)
    }
}

/// Go's conversion `uint32(value)`.
fn low_half(value: u64) -> u32 {
    #[expect(clippy::cast_possible_truncation, reason = "Go cuts to uint32 here")]
    let low = value as u32;
    low
}
