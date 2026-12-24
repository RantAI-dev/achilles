//! Our code, not a port. It calls the three ported pieces for one VP8 stream whose source never
//! changes, the way LiveKit's forwarder does, and goes away when the port of the forwarder lands.
//!
//! It follows `getTranslationParamsVideo`, `getTranslationParamsCommon`, `processSourceSwitch` and
//! `translateCodecHeader` of `pkg/sfu/forwarder.go`, and `Select` and `SelectTemporal` of
//! `pkg/sfu/videolayerselector`, at LiveKit v1.14.1 (`8a74bad9`, Apache-2.0). A file and a line in
//! a comment below are of that commit, under `pkg/sfu/`. In front of the three stands
//! [`PaddingFilter`], which does what the receive buffer there does with padding.
//!
//! Left out, because one source with one spatial layer never gets there: spatial layers, a change
//! of source, sender reports, mute, padding the server sends on its own, the dependency descriptor
//! and the downgrade pause.

use std::fmt;

use super::PaddingFilter;
use crate::codecmunger::{self, CodecMungerError, MAX_HEADER_SIZE};
use crate::packet::PacketInfo;
use crate::rtpmunger::{self, RtpMunger, SequenceNumberOrdering, TranslationParamsRtp};
use crate::videolayerselector::temporallayerselector::{self, TemporalLayerSelector};

// buffer/videolayer.go:21
const INVALID_LAYER_TEMPORAL: i32 = -1;
/// Ours. Go goes up to 3 (buffer/videolayer.go:24), our publishers send at most three layers.
const MAX_LAYER_TEMPORAL: i32 = 2;

/// What to do with one packet. The fields of the Go struct (forwarder.go:195-215) this path sets.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TranslationParams {
    pub should_drop: bool,
    /// The packet is dropped, but its outgoing number is given away: send a packet with an empty
    /// payload under the numbers in `rtp`.
    pub pad_dropped_slot: bool,
    /// For a dropped packet only of use with `pad_dropped_slot`. Go leaves the number of a drop it
    /// has rolled back in here (forwarder.go:2218), and the next packet gets that number.
    pub rtp: TranslationParamsRtp,
    pub marker: bool,
    /// How many bytes at the start of the payload [`Self::codec_header`] replaces.
    pub incoming_header_size: usize,
    pub codec_bytes: [u8; MAX_HEADER_SIZE],
    pub codec_bytes_len: usize,
}

impl TranslationParams {
    // forwarder.go:217-220, codecHeader
    /// The bytes that replace the start of the payload. Empty for a packet without payload.
    #[must_use]
    pub fn codec_header(&self) -> &[u8] {
        self.codec_bytes
            .get(..self.codec_bytes_len)
            .unwrap_or(&self.codec_bytes)
    }
}

/// A packet the dropper could not translate. The caller drops it and sends nothing in its place
/// (downtrack.go:1080-1087). Its outgoing number stays unused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropperError {
    RtpMunger(rtpmunger::Error),
    /// [`CodecMungerError::NotVp8`] for a packet with a payload and no VP8 descriptor.
    CodecMunger(CodecMungerError),
}

impl fmt::Display for DropperError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RtpMunger(error) => error.fmt(f),
            Self::CodecMunger(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for DropperError {}

/// Forwards one VP8 stream without the temporal layers above a target.
#[derive(Debug, Clone)]
pub struct TemporalDropper {
    padding_filter: PaddingFilter,
    rtp_munger: RtpMunger,
    codec_munger: codecmunger::Vp8,
    temporal_selector: temporallayerselector::Vp8,
    current_temporal: i32,
    target_temporal: i32,
    started: bool,
}

impl Default for TemporalDropper {
    fn default() -> Self {
        Self::new()
    }
}

impl TemporalDropper {
    /// Starts with the highest layer as the target. Go starts without a target and waits for its
    /// allocator (videolayerselector/base.go:49), which we do not have.
    #[must_use]
    pub fn new() -> Self {
        Self {
            padding_filter: PaddingFilter::new(),
            rtp_munger: RtpMunger::new(),
            codec_munger: codecmunger::Vp8::new(),
            temporal_selector: temporallayerselector::Vp8::new(),
            // videolayerselector/base.go:52
            current_temporal: INVALID_LAYER_TEMPORAL,
            target_temporal: MAX_LAYER_TEMPORAL,
            started: false,
        }
    }

    // videolayerselector/base.go:93-96, SetTarget
    /// The highest temporal layer the subscriber should get, 0 to 2; a value outside is moved to
    /// the nearest of them. Takes effect as the selector allows: a step down after the end of a
    /// frame, a step up at a sync frame of the next layer or at a key frame.
    pub fn set_target_temporal(&mut self, layer: i32) {
        // Go reads -1 as a paused stream (forwarder.go:2286-2290), which is not a layer.
        self.target_temporal = layer.clamp(0, MAX_LAYER_TEMPORAL);
    }

    #[must_use]
    pub fn target_temporal(&self) -> i32 {
        self.target_temporal
    }

    /// The highest layer the subscriber gets now, -1 before the start.
    #[must_use]
    pub fn current_temporal(&self) -> i32 {
        self.current_temporal
    }

    // videolayerselector/base.go:110-114, CheckSync: locked once a key frame set the layer
    /// True until the first key frame was forwarded: the caller asks the publisher for a key frame.
    #[must_use]
    pub fn needs_key_frame(&self) -> bool {
        !self.started
    }

    // forwarder.go:2252-2385, getTranslationParamsVideo
    /// One call per received packet of the stream, in arrival order.
    pub fn on_packet(&mut self, pkt: &PacketInfo<'_>) -> Result<TranslationParams, DropperError> {
        let mut tp = TranslationParams::default();

        // buffer_base.go:933-1020, before the forwarder sees the packet. Nothing here says whether
        // a packet is a second copy, so none counts as one.
        let Some(ext_sequence_number) = self.padding_filter.filter(
            pkt.ext_sequence_number,
            pkt.payload.is_empty(),
            pkt.is_out_of_order,
            false,
        ) else {
            tp.should_drop = true;
            return Ok(tp);
        };
        let pkt = &PacketInfo {
            ext_sequence_number,
            ..pkt.clone()
        };

        // videolayerselector/simulcast.go:96 and 158-159: without a key frame no layer is selected,
        // and the packet is not relevant, so forwarder.go:2314-2329 drops it without counting it.
        if !self.started && !pkt.is_key_frame {
            tp.should_drop = true;
            return Ok(tp);
        }

        // forwarder.go:2334 and simulcast.go:157
        tp.marker = pkt.marker;

        // forwarder.go:2174, once, because the source never changes
        if !self.started {
            // forwarder.go:1924-1926. The caller at :2175-2189 drops the packet without an error
            // and rolls the selector back, so nothing has changed.
            if pkt.is_out_of_order {
                tp.should_drop = true;
                return Ok(tp);
            }
            self.start(pkt);
        }

        self.translate(pkt, &mut tp)?;
        Ok(tp)
    }

    // forwarder.go:1928-1942, processSourceSwitch for the first packet
    fn start(&mut self, pkt: &PacketInfo<'_>) {
        // simulcast.go:127, the layer of the key frame. The temporal selector then moves it.
        self.current_temporal = pkt.temporal;
        self.started = true;
        self.rtp_munger.set_last_sn_ts(pkt);
        self.codec_munger.set_last(pkt);
    }

    // forwarder.go:2209-2224, the end of getTranslationParamsCommon
    fn translate(
        &mut self,
        pkt: &PacketInfo<'_>,
        tp: &mut TranslationParams,
    ) -> Result<(), DropperError> {
        // forwarder.go:2209: the RTP munger counts every packet before a layer is looked at
        match self.rtp_munger.update_and_get_sn_ts(pkt, tp.marker) {
            Ok(rtp) => tp.rtp = rtp,
            // forwarder.go:2210-2214. The munger has closed the slot of a padding packet itself.
            Err(
                rtpmunger::Error::PaddingOnlyPacket
                | rtpmunger::Error::DuplicatePacket
                | rtpmunger::Error::OutOfOrderSequenceNumberCacheMiss,
            ) => {
                tp.should_drop = true;
                return Ok(());
            }
            // forwarder.go:2215
            Err(error) => return Err(DropperError::RtpMunger(error)),
        }

        // forwarder.go:2220-2224: a packet without payload that the munger answers is forwarded as
        // it is, and the layer does not move
        if pkt.payload.is_empty() {
            return Ok(());
        }
        self.translate_codec_header(pkt, tp)
    }

    // forwarder.go:2387-2419, translateCodecHeader
    fn translate_codec_header(
        &mut self,
        pkt: &PacketInfo<'_>,
        tp: &mut TranslationParams,
    ) -> Result<(), DropperError> {
        // forwarder.go:2389, videolayerselector/base.go:159-180: `this` is for this packet, `next`
        // is kept even when the packet is then dropped
        let (this, next) =
            self.temporal_selector
                .select(pkt, self.current_temporal, self.target_temporal);
        self.current_temporal = next;

        // forwarder.go:2391-2396
        let sn_ordering = tp.rtp.sn_ordering;
        let error = match self.codec_munger.update_and_get(
            pkt,
            sn_ordering == SequenceNumberOrdering::OutOfOrder,
            sn_ordering == SequenceNumberOrdering::Gap,
            this,
        ) {
            // forwarder.go:2415-2418
            Ok((incoming_header_size, header)) => {
                tp.incoming_header_size = incoming_header_size;
                tp.codec_bytes = header.bytes;
                tp.codec_bytes_len = header.len;
                return Ok(());
            }
            Err(error) => error,
        };

        match error {
            // forwarder.go:2398-2410
            CodecMungerError::FilteredTemporalLayer
            | CodecMungerError::OutOfOrderVp8PictureIdCacheMiss
            | CodecMungerError::FilteredOutOfOrder => {
                tp.should_drop = true;
                match sn_ordering {
                    // forwarder.go:2401-2405: close the slot, so the drop leaves no hole
                    SequenceNumberOrdering::Contiguous => {
                        if error == CodecMungerError::FilteredTemporalLayer {
                            self.rtp_munger.packet_dropped(pkt);
                        }
                    }
                    // forwarder.go:2406-2408 and 2322-2323: a rollback here would refuse the late
                    // copies of the missing packets, so the caller fills the slot
                    SequenceNumberOrdering::Gap | SequenceNumberOrdering::OutOfOrder => {
                        tp.pad_dropped_slot = true;
                    }
                    SequenceNumberOrdering::Duplicate => {}
                }
                Ok(())
            }
            // forwarder.go:2413: no rollback and no empty packet
            CodecMungerError::NotVp8 | CodecMungerError::Descriptor(_) => {
                Err(DropperError::CodecMunger(error))
            }
        }
    }
}

#[cfg(test)]
#[path = "temporal_dropper_tests.rs"]
mod tests;
