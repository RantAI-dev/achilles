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

// Rust port of pkg/sfu/forwarder.go:1838-1889 and 2169-2419 at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences D-6, D-7, D-9, D-10, D-11.

//! What happens to one received packet: whether it goes to the subscriber, and with which sequence
//! number, timestamp, marker and codec header.

use super::source_switch::SwitchError;
use super::{ForwardError, Forwarder, Kind, TranslationParams};
use crate::buffer::INVALID_LAYER_SPATIAL;
use crate::codecmunger::CodecMungerError;
use crate::packet::{MonoNanos, PacketInfo};
use crate::rtpmunger::{self, SequenceNumberOrdering};
use crate::send_clock::SendClock;
use crate::videolayerselector::VideoLayerSelectorResult;

impl Forwarder {
    // forwarder.go:1838-1866, the second result of FilterRTX
    /// Listed difference D-10: for which spatial layers a resend request is not answered, without
    /// the list of sequence numbers. The engine's transport answers every resend request itself.
    #[must_use]
    pub fn rtx_disallowed_layers(&self) -> [bool; 3] {
        //
        // Curb RTX when deficient for two cases
        //   1. Target layer is lower than current layer. When current hits target, a key frame should flush the decoder.
        //   2. Requested layer is higher than current. Current layer's key frame should have flushed encoder.
        //      Remote might ask for older layer because of its jitter buffer, but let it starve as channel is already congested.
        //
        // Without the curb, when congestion hits, RTX rate could be so high that it further congests the channel.
        //
        let current_layer = self.vls.get_current();
        let target_layer = self.vls.get_target();
        [0, 1, 2].map(|layer| {
            self.is_deficient_locked()
                && (target_layer.spatial < current_layer.spatial || layer > current_layer.spatial)
        })
    }

    // forwarder.go:1868-1889
    /// One call per received packet of every layer of the track, in arrival order. `layer` is the
    /// spatial layer the packet belongs to, 0 for audio, and `now` what Go reads from its clock.
    ///
    /// While muted, by the subscriber or the publisher, and for video also while paused, every
    /// packet is dropped, whatever its `layer`, and nothing changes.
    ///
    /// [`ForwardError::Invalid`] is for a layer outside 0 to 2 (D-6), and nothing has changed then.
    /// Video: `layer` or the reference layer is one, and the packet would go to the layer selector.
    /// Audio: `layer` is one, and would become the reference layer; for any other packet it gives
    /// the answer Go gives.
    ///
    /// After the other errors the caller drops the packet, and its outgoing number stays unused, as
    /// `downtrack.go:1080-1087` does.
    pub fn get_translation_params(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        layer: i32,
        now: MonoNanos,
        clock: &SendClock,
    ) -> Result<TranslationParams, ForwardError> {
        if self.muted || self.pub_muted {
            return Ok(TranslationParams {
                should_drop: true,
                ..TranslationParams::default()
            });
        }

        match self.kind {
            Kind::Audio => self.get_translation_params_audio(ext_pkt, layer, now, clock),
            Kind::Video => self.get_translation_params_video(ext_pkt, layer, now, clock),
        }
    }

    // forwarder.go:2169-2226
    /// Returns whether the stream starts with this packet.
    fn get_translation_params_common(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        layer: i32,
        now: MonoNanos,
        clock: &SendClock,
        tp: &mut TranslationParams,
    ) -> Result<bool, ForwardError> {
        let mut starting = false;
        if self.last_ssrc != ext_pkt.ssrc {
            let switched;
            (starting, switched) = self.process_source_switch(ext_pkt, layer, now, clock);
            if switched == Err(SwitchError::NoSuchReferenceLayer) {
                return Err(ForwardError::Invalid);
            }
            if switched.is_err() {
                tp.should_drop = true;
                self.vls.rollback();
                return Ok(starting);
            }
            self.last_ssrc = ext_pkt.ssrc;
            // `int8(extPkt.Packet.PayloadType)`
            self.last_reference_payload_type = ext_pkt.payload_type.cast_signed();
            self.last_switch_ext_incoming_ts = ext_pkt.ext_timestamp;
        }

        match self.rtp_munger.update_and_get_sn_ts(ext_pkt, tp.marker) {
            Ok(tp_rtp) => tp.rtp = tp_rtp,
            Err(error) => {
                tp.should_drop = true;
                return match error {
                    rtpmunger::Error::PaddingOnlyPacket
                    | rtpmunger::Error::DuplicatePacket
                    | rtpmunger::Error::OutOfOrderSequenceNumberCacheMiss => Ok(starting),
                    error => Err(error.into()),
                };
            }
        }

        if !ext_pkt.payload.is_empty() {
            self.translate_codec_header(ext_pkt, tp)?;
        }

        Ok(starting)
    }

    // forwarder.go:2228-2237
    /// The marker of an audio packet is not passed on, as Go, `:2230`.
    fn get_translation_params_audio(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        layer: i32,
        now: MonoNanos,
        clock: &SendClock,
    ) -> Result<TranslationParams, ForwardError> {
        let mut tp = TranslationParams::default();
        tp.is_starting = self.get_translation_params_common(ext_pkt, layer, now, clock, &mut tp)?;
        Ok(tp)
    }

    // forwarder.go:2239-2250. Left out (D-9): :2240-2242, the dependency descriptor, and
    // :2244-2246, VP9. Neither can be reached, so what is left is the answer for VP8 and Opus.
    pub(super) fn is_end_of_layer_frame(&self, _ext_pkt: &PacketInfo<'_>) -> bool {
        false
    }

    // forwarder.go:2252-2385. Left out (D-9), all of it for the dependency descriptor and none of it
    // reachable without one: :2254-2272 and :2273-2284, a publisher that stops sending it or sends
    // picture IDs with it, :2294-2313, the same for the SVC selectors, :2333, its bytes in the
    // answer, and :2376-2382, passing it on.
    fn get_translation_params_video(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        layer: i32,
        now: MonoNanos,
        clock: &SendClock,
    ) -> Result<TranslationParams, ForwardError> {
        let mut tp = TranslationParams::default();

        if !self.vls.get_target().is_valid() {
            // stream is paused by streamallocator
            tp.should_drop = true;
            return Ok(tp);
        }

        // D-6, before the selector, which can already change the current and the target layer
        // (simulcast.go:132-152)
        let reference_layer = self.reference_layer_spatial;
        if !self.has_ref_info(layer)
            || (reference_layer != INVALID_LAYER_SPATIAL && !self.has_ref_info(reference_layer))
        {
            return Err(ForwardError::Invalid);
        }

        let result = self.vls.select(ext_pkt, layer);
        if !result.is_selected {
            self.drop_unselected(ext_pkt, result, &mut tp);
            return Ok(tp);
        }
        tp.is_resuming = result.is_resuming;
        tp.is_switching = result.is_switching;
        tp.marker = result.rtp_marker;
        tp.is_end_of_layer_frame = self.is_end_of_layer_frame(ext_pkt);
        self.packet_temporal = self.vls.get_current().temporal;

        tp.is_starting = self.get_translation_params_common(ext_pkt, layer, now, clock, &mut tp)?;
        if tp.should_drop {
            return Ok(tp);
        }

        // FlagPauseOnDowngrade is true
        if self.is_deficient_locked()
            && self.vls.get_target().spatial < self.vls.get_current().spatial
        {
            //
            // If target layer is lower than both the current and
            // maximum subscribed layer, it is due to bandwidth
            // constraints that the target layer has been switched down.
            // Continuing to send higher layer will only exacerbate the
            // situation by putting more stress on the channel. So, drop it.
            //
            // In the other direction, it is okay to keep forwarding till
            // switch point to get a smoother stream till the higher
            // layer key frame arrives.
            //
            // Note that it is possible for client subscription layer restriction
            // to coincide with server restriction due to bandwidth limitation,
            // In the case of subscription change, higher should continue streaming
            // to ensure smooth transition.
            //
            // To differentiate between the two cases, drop only when in DEFICIENT state.
            //
            // Roll the outgoing timestamp back, or pad a gap. Leaving the dropped
            // packet's timestamp in place holds the switch clock on the higher layer,
            // so a lower layer that stays a little behind is rejected on every keyframe.
            tp.should_drop = true;
            match tp.rtp.sn_ordering {
                SequenceNumberOrdering::Contiguous => self.rtp_munger.packet_dropped(ext_pkt),
                SequenceNumberOrdering::Gap | SequenceNumberOrdering::OutOfOrder => {
                    tp.pad_dropped_slot = true;
                }
                SequenceNumberOrdering::Duplicate => {}
            }
        }

        Ok(tp)
    }

    // forwarder.go:2314-2330, the end of the branch for a packet the selector does not take. The
    // simulcast selector never says that such a packet is relevant (simulcast.go:159).
    pub(super) fn drop_unselected(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        result: VideoLayerSelectorResult,
        tp: &mut TranslationParams,
    ) {
        tp.should_drop = true;
        if self.started && result.is_relevant {
            // call to update highest incoming sequence number and other internal structures
            if let Ok(tp_rtp) = self
                .rtp_munger
                .update_and_get_sn_ts(ext_pkt, result.rtp_marker)
            {
                match tp_rtp.sn_ordering {
                    SequenceNumberOrdering::Contiguous => self.rtp_munger.packet_dropped(ext_pkt),
                    SequenceNumberOrdering::Gap | SequenceNumberOrdering::OutOfOrder => {
                        // a rollback after a gap moves the last outgoing number below the missing
                        // packets' slots and their late copies are rejected, so pad the slot instead
                        tp.rtp = tp_rtp;
                        tp.pad_dropped_slot = true;
                    }
                    SequenceNumberOrdering::Duplicate => {}
                }
            }
        }
    }

    // forwarder.go:2387-2419
    fn translate_codec_header(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        tp: &mut TranslationParams,
    ) -> Result<(), ForwardError> {
        // codec specific forwarding check and any needed packet munging
        let tl = self.vls.select_temporal(ext_pkt);
        self.packet_temporal = tl;
        let sn_ordering = tp.rtp.sn_ordering;
        let error = match self.codec_munger.update_and_get(
            ext_pkt,
            sn_ordering == SequenceNumberOrdering::OutOfOrder,
            sn_ordering == SequenceNumberOrdering::Gap,
            tl,
        ) {
            Ok((input_size, codec_header)) => {
                tp.incoming_header_size = input_size;
                tp.codec_bytes = codec_header.bytes;
                tp.codec_bytes_len = codec_header.len;
                return Ok(());
            }
            Err(error) => error,
        };

        tp.should_drop = true;
        match error {
            CodecMungerError::FilteredTemporalLayer
            | CodecMungerError::OutOfOrderVp8PictureIdCacheMiss
            | CodecMungerError::FilteredOutOfOrder => {
                match sn_ordering {
                    SequenceNumberOrdering::Contiguous => {
                        if error == CodecMungerError::FilteredTemporalLayer {
                            // filtered temporal layer, update sequence number offset to prevent holes
                            self.rtp_munger.packet_dropped(ext_pkt);
                        }
                    }
                    SequenceNumberOrdering::Gap | SequenceNumberOrdering::OutOfOrder => {
                        // no rollback after a gap, see getTranslationParamsVideo
                        tp.pad_dropped_slot = true;
                    }
                    SequenceNumberOrdering::Duplicate => {}
                }
                Ok(())
            }
            error @ (CodecMungerError::NotVp8 | CodecMungerError::Descriptor(_)) => {
                Err(error.into())
            }
        }
    }
}
