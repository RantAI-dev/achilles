//! Packets, reports and answers for the tests of the packet half, after LiveKit's
//! `pkg/sfu/testutils/data.go` and the helpers of `pkg/sfu/forwarder_test.go`.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::{Forwarder, SenderReport, TranslationParams};
use crate::codec::vp8::Vp8Descriptor;
use crate::packet::PacketInfo;
use crate::rtpmunger::{SequenceNumberOrdering, TranslationParamsRtp};
use crate::send_clock::{SendClock, SentPacket};

pub(super) const SECOND: i64 = 1_000_000_000;
/// Every test starts here. The value means nothing, only the time since then counts. A test goes back
/// a few seconds from it, and the send clock takes the time 0 for none.
pub(super) const NOW: i64 = 50 * SECOND;

pub(super) const SSRC: u32 = 0x1234_5678;
pub(super) const OTHER_SSRC: u32 = 0x8765_4321;

// data.go:44-81, GetTestExtPacket, with PayloadSize 20
pub(super) fn packet(sn: u64, ts: u64, ssrc: u32) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: sn,
        ext_timestamp: ts,
        ssrc,
        payload_type: 0,
        marker: false,
        payload: &[0; 20],
        spatial: 0,
        temporal: 0,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

// data.go:85-99, GetTestExtPacketVP8
pub(super) fn with_vp8<'a>(packet: PacketInfo<'a>, vp8: &Vp8Descriptor) -> PacketInfo<'a> {
    PacketInfo {
        is_key_frame: vp8.is_key_frame,
        temporal: i32::from(vp8.tid),
        vp8: Some(vp8.clone()),
        ..packet
    }
}

/// The descriptor most Go tests start from.
pub(super) fn descriptor() -> Vp8Descriptor {
    Vp8Descriptor {
        first_byte: 25,
        s: false,
        i: true,
        m: true,
        picture_id: 13467,
        l: true,
        tl0_pic_idx: 233,
        t: true,
        tid: 0,
        y: true,
        k: true,
        key_idx: 23,
        header_size: 6,
        is_key_frame: true,
    }
}

pub(super) fn dropped() -> TranslationParams {
    TranslationParams {
        should_drop: true,
        ..TranslationParams::default()
    }
}

/// The numbers of an answer, for a stream that started below 65,536, so the number for the
/// transport is the same.
pub(super) fn rtp(sn_ordering: SequenceNumberOrdering, sn: u64, ts: u64) -> TranslationParamsRtp {
    TranslationParamsRtp {
        sn_ordering,
        ext_sequence_number: sn,
        ext_timestamp: ts,
        wire_sequence_number: sn,
    }
}

/// An answer that carries this descriptor in place of the first `incoming` bytes.
pub(super) fn with_header(
    tp: TranslationParams,
    incoming: usize,
    vp8: &Vp8Descriptor,
) -> TranslationParams {
    let (codec_bytes, codec_bytes_len) = vp8.marshal().unwrap();
    TranslationParams {
        incoming_header_size: incoming,
        codec_bytes,
        codec_bytes_len,
        ..tp
    }
}

/// The call of a Go test that has no `rtpStats`.
#[track_caller]
pub(super) fn translate(
    f: &mut Forwarder,
    packet: &PacketInfo<'_>,
    layer: i32,
) -> TranslationParams {
    f.get_translation_params(packet, layer, NOW, &SendClock::new())
        .unwrap()
}

// forwarder_test.go:2945-2959, wrapTestKeyFrame. Go sends H.264 there, which has no temporal layers;
// a VP8 key frame of temporal layer 0 takes the same way through the forwarder.
pub(super) fn key_frame(ssrc: u32, sn: u64, ts: u64) -> PacketInfo<'static> {
    PacketInfo {
        marker: true,
        ..with_vp8(packet(sn, ts, ssrc), &descriptor())
    }
}

/// An NTP time of `nanos` after some second of the year 2023, rounded down.
pub(super) fn ntp(nanos: u64) -> u64 {
    let fraction = ((nanos % 1_000_000_000) << 32) / 1_000_000_000;
    ((3_900_000_000 + nanos / 1_000_000_000) << 32) | fraction
}

// forwarder_test.go:2961-2969, wrapTestSenderReport
pub(super) fn report(ntp_timestamp: u64, rtp_ts: u32) -> Option<SenderReport> {
    Some(SenderReport {
        rtp_timestamp: rtp_ts,
        rtp_timestamp_ext: u64::from(rtp_ts),
        ntp_timestamp,
        at: NOW,
        at_adjusted: NOW,
        ..SenderReport::default()
    })
}

/// The clock of a stream whose first packet went out at `now` with this timestamp.
pub(super) fn clock_from(now: i64, ext_timestamp: u64) -> SendClock {
    let mut clock = SendClock::new();
    clock.set_clock_rate(90_000);
    clock.on_packet(
        now,
        &SentPacket {
            time: now,
            ext_sequence_number: 1000,
            ext_timestamp,
            has_payload: true,
            is_out_of_order: false,
        },
    );
    clock
}
