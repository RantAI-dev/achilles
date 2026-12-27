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

// Rust port of pkg/sfu/forwarder.go:2421-2513 at LiveKit v1.14.1 (8a74bad9). Changed: translated to
// Rust; differences D-7, D-8.

//! Packets the server makes itself: padding, and the blank frames at the end of a stream.

use super::{ForwardError, Forwarder};
use crate::codecmunger::CodecHeader;
use crate::packet::{MonoNanos, PacketInfo};
use crate::rtpmunger::SnTs;
use crate::send_clock::SendClock;

impl Forwarder {
    // forwarder.go:2421-2451
    /// Starts the outgoing stream before the first packet of the source. Does nothing once it has
    /// started.
    ///
    /// Go draws the two numbers here, the caller does it for this function (D-8):
    /// - `start_sequence_number` from 32,768 to 49,151 (`rand.Intn(1<<14) + 1<<15`, `:2430`),
    /// - `start_timestamp` from 2^31 to 2^31 + 2^30 - 1 (`rand.Intn(1<<30) + 1<<31`, `:2431`).
    pub fn maybe_start(
        &mut self,
        now: MonoNanos,
        start_sequence_number: u16,
        start_timestamp: u32,
    ) {
        if self.started {
            return;
        }

        self.started = true;
        self.pre_start_time = Some(now);
        self.start_pending = true;

        self.rtp_munger.set_last_sn_ts(&PacketInfo {
            ext_sequence_number: u64::from(start_sequence_number),
            ext_timestamp: u64::from(start_timestamp),
            // the munger reads nothing below here, and Go leaves it at zero
            ssrc: 0,
            payload_type: 0,
            marker: false,
            payload: &[],
            spatial: 0,
            temporal: 0,
            is_key_frame: false,
            vp8: None,
            is_out_of_order: false,
            arrival: 0,
        });

        self.ext_first_ts = u64::from(start_timestamp);
    }

    // forwarder.go:2453-2474
    /// The numbers of `num` padding packets. The last three arguments are those of
    /// [`Self::maybe_start`], which Go calls here, and count only before the start.
    pub fn get_sn_ts_for_padding(
        &mut self,
        num: usize,
        frame_rate: u32,
        force_marker: bool,
        now: MonoNanos,
        start_sequence_number: u16,
        start_timestamp: u32,
    ) -> Result<Vec<SnTs>, ForwardError> {
        self.maybe_start(now, start_sequence_number, start_timestamp);

        // padding is used for probing. Padding packets should only
        // be at frame boundaries to ensure decoder sequencer does
        // not get out-of-sync. But, when a stream is paused,
        // force a frame marker as a restart of the stream will
        // start with a key frame which will reset the decoder.
        let force_marker = force_marker || !self.vls.get_target().is_valid();
        let ext_last_ts = self.rtp_munger.get_ext_last_timestamp();
        Ok(self.rtp_munger.update_and_get_padding_sn_ts(
            num,
            self.clock_rate,
            frame_rate,
            force_marker,
            ext_last_ts,
        )?)
    }

    // forwarder.go:2476-2506
    /// The numbers of `num_packets` blank frames, and whether one more in front of them ends the
    /// frame that is open. The last two arguments are those of [`Self::maybe_start`].
    pub fn get_sn_ts_for_blank_frames(
        &mut self,
        frame_rate: u32,
        num_packets: usize,
        now: MonoNanos,
        clock: &SendClock,
        start_sequence_number: u16,
        start_timestamp: u32,
    ) -> Result<(Vec<SnTs>, bool), ForwardError> {
        self.maybe_start(now, start_sequence_number, start_timestamp);

        let frame_end_needed = !self.rtp_munger.is_on_frame_boundary();
        // a count at the limit is refused by the munger
        let num_packets = num_packets.saturating_add(usize::from(frame_end_needed));

        let ext_last_ts = self.rtp_munger.get_ext_last_timestamp();
        let mut ext_expected_ts = clock.expected_rtp_timestamp(now).unwrap_or(ext_last_ts);
        if ext_expected_ts.wrapping_sub(ext_last_ts).cast_signed() <= 0 {
            ext_expected_ts = ext_last_ts.wrapping_add(1);
        }
        let snts = self.rtp_munger.update_and_get_padding_sn_ts(
            num_packets,
            self.clock_rate,
            frame_rate,
            frame_end_needed,
            ext_expected_ts,
        )?;
        Ok((snts, frame_end_needed))
    }

    // forwarder.go:2508-2513
    /// The codec header of a padding or blank frame: of the open picture when that still has to
    /// end, of a new one otherwise.
    pub fn get_padding(&mut self, frame_end_needed: bool) -> Result<CodecHeader, ForwardError> {
        Ok(self
            .codec_munger
            .update_and_get_padding(!frame_end_needed)?)
    }

    /// The number to give the transport for a number of [`SnTs`] (D-11), see
    /// [`crate::rtpmunger::RtpMunger::wire_sequence_number`].
    #[must_use]
    pub fn wire_sequence_number(&self, ext_sequence_number: u64) -> u64 {
        self.rtp_munger.wire_sequence_number(ext_sequence_number)
    }
}
