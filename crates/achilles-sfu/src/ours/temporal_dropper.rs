//! Our code, not a port. It calls the three ported pieces for one outgoing VP8 stream, the way
//! LiveKit's forwarder does, and goes away when the port of the forwarder lands.
//!
//! It follows `getTranslationParamsVideo`, `getTranslationParamsCommon`, `processSourceSwitch` and
//! `translateCodecHeader` of `pkg/sfu/forwarder.go`, and `Select` and `SelectTemporal` of
//! `pkg/sfu/videolayerselector`, at LiveKit v1.14.1 (`8a74bad9`, Apache-2.0). A file and a line in
//! a comment below are of that commit, under `pkg/sfu/`. In front of the three stand two types that
//! do what the receive buffer there does before the forwarder sees a packet: [`ReceivedWindow`] drops
//! second copies and packets that are too old, and [`PaddingFilter`] takes padding out.
//!
//! The caller picks the source and says when it changes, see [`TemporalDropper::switch_source`].
//! A packet of another source is dropped and counted.
//!
//! Left out: the choice of a spatial layer, sender reports (the caller works out the timestamp of
//! a new source), mute, padding the server sends on its own, the dependency descriptor and the
//! downgrade pause.

use std::fmt;

use super::{PaddingFilter, Received, ReceivedWindow, padding_filter};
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

/// Packets the dropper refused for a reason the caller should hear of.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DropperCounters {
    /// Packets dropped because their source is not the active one: a change of source without
    /// [`TemporalDropper::switch_source`], packets passed on after it answered `false`, or packets
    /// of the source before that were still on the way.
    pub other_source: u64,
}

/// Forwards one VP8 stream without the temporal layers above a target.
#[derive(Debug, Clone)]
pub struct TemporalDropper {
    received: ReceivedWindow,
    padding_filter: PaddingFilter,
    /// What the padding filters of the sources before this one counted.
    earlier_padding: padding_filter::Counters,
    rtp_munger: RtpMunger,
    codec_munger: codecmunger::Vp8,
    temporal_selector: temporallayerselector::Vp8,
    current_temporal: i32,
    target_temporal: i32,
    started: bool,
    /// The SSRC the window and the padding filter belong to. After the start no other one is taken.
    active_ssrc: Option<u32>,
    counters: DropperCounters,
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
            received: ReceivedWindow::new(),
            padding_filter: PaddingFilter::new(),
            earlier_padding: padding_filter::Counters::default(),
            rtp_munger: RtpMunger::new(),
            codec_munger: codecmunger::Vp8::new(),
            temporal_selector: temporallayerselector::Vp8::new(),
            // videolayerselector/base.go:52
            current_temporal: INVALID_LAYER_TEMPORAL,
            target_temporal: MAX_LAYER_TEMPORAL,
            started: false,
            active_ssrc: None,
            counters: DropperCounters::default(),
        }
    }

    // videolayerselector/base.go:93-96, SetTarget
    /// The highest temporal layer the subscriber should get, 0 to 2; a value outside is moved to
    /// the nearest of them. Takes effect as the selector allows: a step down after the end of a
    /// frame, a step up at a sync frame of the next layer or at a key frame.
    ///
    /// -1 does not pause the stream, as it would in LiveKit (forwarder.go:2286-2290): it is moved
    /// to 0, and layer 0 goes on. A caller that wants to pause stops sending packets to the dropper
    /// itself.
    pub fn set_target_temporal(&mut self, layer: i32) {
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

    #[must_use]
    pub fn counters(&self) -> DropperCounters {
        self.counters
    }

    /// What the padding filter could not do, added up over every source of this stream.
    #[must_use]
    pub fn padding_counters(&self) -> padding_filter::Counters {
        self.earlier_padding.plus(self.padding_filter.counters())
    }

    // rtpmunger.go:105-107, GetExtLastTimestamp
    /// The extended outgoing timestamp of the newest packet that went out, `None` before the start.
    /// A late packet that fills an older slot does not move it, and neither does a packet dropped
    /// for its layer.
    #[must_use]
    pub fn last_outgoing_timestamp(&self) -> Option<u64> {
        self.started
            .then(|| self.rtp_munger.get_ext_last_timestamp())
    }

    // forwarder.go:2174 and 2163-2164, the end of processSourceSwitch for a stream that started
    /// Call for the first packet of a new source, before [`Self::on_packet`] for that same packet.
    /// The new source has its own sequence numbers and timestamps, the outgoing stream goes on.
    /// From a `true` on, its SSRC is the one [`Self::on_packet`] takes.
    ///
    /// `ts_advance` is the distance from [`Self::last_outgoing_timestamp`] to the outgoing timestamp
    /// `first` should get, at least 1. A value that is 0 or negative as an `i64` counts as 1, as
    /// forwarder.go:2140-2144 keeps `extNextTS` above `extLastTS`. LiveKit refuses a switch whose
    /// timestamp lies more than 50 ms behind the last one (forwarder.go:2117-2126); that check is
    /// the caller's.
    ///
    /// `false`: `first` is not the start of a VP8 key frame that arrived in order, and nothing has
    /// changed. The caller drops it, asks the new source for a key frame, asks again until one
    /// comes, and calls again for that one. Without a key frame the stream stands still.
    /// [`Self::needs_key_frame`] does not cover this: it is about the start only, and stays false
    /// here. Before the first key frame of the stream there is nothing to carry over: the answer is
    /// `true` and `on_packet` starts the stream.
    ///
    /// A publisher that starts its numbers again, far lower, on the same SSRC is a change of source
    /// too. Its packets are [`Received::TooOld`] and dropped until this answers `true` for that SSRC.
    /// The dropper does not notice such a restart, that is the caller's part. In our engine the
    /// receive side refuses packets that far back before a caller sees them, so the only change it
    /// hands on is a new SSRC.
    ///
    /// Not again for a source that was accepted: each `true` is a new switch.
    ///
    /// Two differences from LiveKit:
    /// - Another source begins at a key frame. LiveKit moves its offsets at the first packet it
    ///   selects of the new SSRC (forwarder.go:2169-2174) and waits for a key frame only when the
    ///   layer changes (videolayerselector/simulcast.go:96 and 158), so there a publisher that
    ///   starts again on the same layer goes on at once. Here it waits, because the receiver's
    ///   decoder can not use pictures that refer to ones it never got.
    /// - A late packet is not a switch point. LiveKit looks at the order only when a stream starts
    ///   or catches up (forwarder.go:1924 and 1944). Here the outgoing stream carries the key frame
    ///   of a new source from its first packet on.
    #[must_use]
    pub fn switch_source(&mut self, first: &PacketInfo<'_>, ts_advance: u64) -> bool {
        if !self.started {
            self.follow_source(first.ssrc);
            return true;
        }
        // The key frame and the order are our differences, see above. Without a descriptor the codec
        // munger would keep the numbers of the old source.
        if !first.is_key_frame
            || first.is_out_of_order
            || first.vp8.is_none()
            || first.payload.is_empty()
        {
            return false;
        }
        let ts_advance = if ts_advance.cast_signed() <= 0 {
            1
        } else {
            ts_advance
        };

        // A new filter hands a packet with a payload on as it came, so `first` is what the two
        // mungers below have to see. The new window does not know `first`: `on_packet` has yet to
        // take it.
        self.begin_source(first.ssrc);
        // simulcast.go:127, the layer of the key frame, as at the start
        self.current_temporal = first.temporal;
        // forwarder.go:2163-2164
        self.rtp_munger.update_sn_ts_offsets(first, 1, ts_advance);
        self.codec_munger.update_offsets(first);
        true
    }

    // forwarder.go:2252-2385, getTranslationParamsVideo
    /// One call per received packet of the current source, in arrival order. After the start a
    /// packet of another source is dropped, see [`Self::counters`].
    ///
    /// A second copy of a packet is dropped, and so is a packet 1,024 or more numbers behind the
    /// highest one of its source, see [`Received::TooOld`]. Neither changes anything.
    pub fn on_packet(&mut self, pkt: &PacketInfo<'_>) -> Result<TranslationParams, DropperError> {
        let mut tp = TranslationParams::default();

        // Ours. Before the start no source is active, and the filter follows the packets. After it
        // the numbers of another source mean nothing in this stream.
        if !self.started {
            self.follow_source(pkt.ssrc);
        } else if self.active_ssrc != Some(pkt.ssrc) {
            self.counters.other_source = self.counters.other_source.saturating_add(1);
            tp.should_drop = true;
            return Ok(tp);
        }

        // buffer_base.go:989-1021. LiveKit asks after the padding filter, with the number the filter
        // gave the packet. Here the filter must not count a copy, so the number is the received one.
        if self.received.receive(pkt.ext_sequence_number) != Received::New {
            tp.should_drop = true;
            return Ok(tp);
        }

        // buffer_base.go:933-987. No second copy gets here.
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

        // forwarder.go:2174 for the first source; a later one comes through `switch_source`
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

    /// Before the start only.
    fn follow_source(&mut self, ssrc: u32) {
        if self.active_ssrc != Some(ssrc) {
            self.begin_source(ssrc);
        }
    }

    /// One window and one padding filter per incoming stream.
    fn begin_source(&mut self, ssrc: u32) {
        self.received = ReceivedWindow::new();
        self.earlier_padding = self.padding_counters();
        self.padding_filter = PaddingFilter::new();
        self.active_ssrc = Some(ssrc);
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
