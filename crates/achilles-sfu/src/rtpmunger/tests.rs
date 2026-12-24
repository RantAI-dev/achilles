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
// Rust port of pkg/sfu/rtpmunger_test.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences D-7, D-11.

#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::{Error, RtpMunger, SequenceNumberOrdering, SnTs, TranslationParamsRtp};
use crate::packet::PacketInfo;

static PAYLOAD: [u8; 64] = [0; 64];

// testutils/data.go: the fields of TestExtPacketParams these tests set
#[derive(Clone, Copy, Default)]
struct Params {
    sequence_number: u16,
    sn_cycles: u64,
    timestamp: u32,
    ssrc: u32,
    payload_size: usize,
    marker: bool,
}

// testutils/data.go: GetTestExtPacket
fn packet(params: Params) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: (params.sn_cycles << 16) + u64::from(params.sequence_number),
        ext_timestamp: u64::from(params.timestamp),
        ssrc: params.ssrc,
        payload_type: 0,
        marker: params.marker,
        payload: PAYLOAD.get(..params.payload_size).unwrap(),
        spatial: 0,
        temporal: 0,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

/// The packet most of these tests start with.
fn params(sequence_number: u16, payload_size: usize) -> Params {
    Params {
        sequence_number,
        timestamp: 0x00ab_cdef,
        ssrc: 0x1234_5678,
        payload_size,
        ..Params::default()
    }
}

/// The three fields Go's struct has, to compare as the Go tests do.
fn go_fields(tp: TranslationParamsRtp) -> (SequenceNumberOrdering, u64, u64) {
    (tp.sn_ordering, tp.ext_sequence_number, tp.ext_timestamp)
}

#[test]
fn test_set_last_sn_ts() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 0));

    r.set_last_sn_ts(&ext_pkt);
    assert_eq!(r.ext_highest_incoming_sn, 23332);
    assert_eq!(r.ext_last_sn, 23333);
    assert_eq!(r.ext_last_ts, 0x00ab_cdef);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());
    assert_eq!(r.sn_range_map.get_value(r.ext_last_sn), Ok(0));
    assert_eq!(r.sn_offset, 0);
    assert_eq!(r.ts_offset, 0);
}

#[test]
fn test_update_sn_ts_offsets() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 0));
    r.set_last_sn_ts(&ext_pkt);

    let ext_pkt = packet(Params {
        ssrc: 0x8765_4321,
        ..params(33333, 0)
    });
    r.update_sn_ts_offsets(&ext_pkt, 1, 1);
    assert_eq!(r.ext_highest_incoming_sn, 33332);
    assert_eq!(r.ext_last_sn, 23333);
    assert_eq!(r.ext_last_ts, 0x00ab_cdef);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());
    assert!(r.sn_range_map.get_value(r.ext_last_sn).is_err());
    assert_eq!(r.sn_offset, 9999);
    assert_eq!(r.ts_offset, 0xffff_ffff_ffff_ffff);
}

#[test]
fn test_packet_dropped() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 10));
    r.set_last_sn_ts(&ext_pkt);
    assert_eq!(r.ext_highest_incoming_sn, 23332);
    assert_eq!(r.ext_last_sn, 23333);
    assert_eq!(r.ext_last_ts, 0x00ab_cdef);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());
    assert_eq!(r.sn_range_map.get_value(r.ext_last_sn), Ok(0));
    assert_eq!(r.ts_offset, 0);

    let _ = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker); // update sequence number offset

    // drop a non-head packet, should cause no change in internals
    let ext_pkt = packet(params(33333, 0));
    r.packet_dropped(&ext_pkt);
    assert_eq!(r.ext_highest_incoming_sn, 23333);
    assert_eq!(r.ext_last_sn, 23333);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(0));

    // drop a head packet and check offset increases
    let ext_pkt = packet(params(44444, 20));

    let _ = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker); // update sequence number offset
    assert_eq!(r.ext_last_sn, 44444);

    r.packet_dropped(&ext_pkt);
    assert_eq!(r.ext_last_sn, 23333);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());
    assert_eq!(
        r.sn_range_map.get_value(r.ext_highest_incoming_sn + 1),
        Ok(1)
    );

    let ext_pkt = packet(params(44445, 20));

    let _ = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker); // update sequence number offset
    assert_eq!(r.ext_last_sn, 44444);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(1));
}

#[test]
fn test_out_of_order_sequence_number() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 10));
    r.set_last_sn_ts(&ext_pkt);
    let _ = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker);

    // should not be able to add a missing sequence number to the cache that is before start
    assert!(r.sn_range_map.exclude_range(23332, 23333).is_err());

    // out-of-order sequence number before start should miss
    let ext_pkt = packet(params(23331, 10));
    assert!(r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).is_err());

    //  add a missing sequence number to the cache
    r.sn_range_map.exclude_range(23334, 23335).unwrap();

    let ext_pkt = packet(params(23336, 10));
    let _ = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker);

    // out-of-order sequence number should be munged from cache
    let ext_pkt = packet(params(23335, 10));
    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        (SequenceNumberOrdering::OutOfOrder, 23334, 0x00ab_cdef)
    );

    let ext_pkt = packet(params(23332, 10));
    let err = r
        .update_and_get_sn_ts(&ext_pkt, ext_pkt.marker)
        .unwrap_err();
    assert_eq!(err, Error::OutOfOrderSequenceNumberCacheMiss);
    assert_eq!(err.sn_ordering(), Some(SequenceNumberOrdering::OutOfOrder));
}

#[test]
fn test_duplicate_sequence_number() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 0));
    r.set_last_sn_ts(&ext_pkt);

    // send first packet through
    let _ = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker);

    // send it again - duplicate packet
    let err = r
        .update_and_get_sn_ts(&ext_pkt, ext_pkt.marker)
        .unwrap_err();
    assert_eq!(err, Error::DuplicatePacket);
    assert_eq!(err.sn_ordering(), Some(SequenceNumberOrdering::Duplicate));
}

#[test]
fn test_padding_only_packet() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 0));
    r.set_last_sn_ts(&ext_pkt);

    // contiguous padding only packet should report an error
    let err = r
        .update_and_get_sn_ts(&ext_pkt, ext_pkt.marker)
        .unwrap_err();
    assert_eq!(err, Error::PaddingOnlyPacket);
    assert_eq!(err.sn_ordering(), Some(SequenceNumberOrdering::Contiguous));
    assert_eq!(r.ext_highest_incoming_sn, 23333);
    assert_eq!(r.ext_last_sn, 23333);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());

    // padding only packet with a gap should not report an error
    let ext_pkt = packet(params(23335, 0));

    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        (SequenceNumberOrdering::Gap, 23334, 0x00ab_cdef)
    );
    assert_eq!(r.ext_highest_incoming_sn, 23335);
    assert_eq!(r.ext_last_sn, 23334);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(1));
}

#[test]
fn test_gap_in_sequence_number() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(65533, 33));
    r.set_last_sn_ts(&ext_pkt);

    r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();

    // the packets after the wrap of the sequence number
    let cycled = |sequence_number, payload_size| {
        packet(Params {
            sn_cycles: 1,
            ..params(sequence_number, payload_size)
        })
    };
    // every outgoing packet of this test carries the same timestamp
    let translated = |ordering, sn: u64| (ordering, sn, 0x00ab_cdef_u64);

    // three lost packets
    let ext_pkt = cycled(1, 33);
    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        translated(SequenceNumberOrdering::Gap, 65536 + 1)
    );
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 1);
    assert_eq!(r.ext_last_sn, 65536 + 1);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(0));

    // ensure missing sequence numbers have correct cached offset
    for i in 65534..65536 + 1 {
        assert_eq!(r.sn_range_map.get_value(i), Ok(0));
    }

    // a padding only packet should be dropped
    let ext_pkt = cycled(2, 0);
    let err = r
        .update_and_get_sn_ts(&ext_pkt, ext_pkt.marker)
        .unwrap_err();
    assert_eq!(err, Error::PaddingOnlyPacket);
    assert_eq!(err.sn_ordering(), Some(SequenceNumberOrdering::Contiguous));
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 2);
    assert_eq!(r.ext_last_sn, 65536 + 1);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());

    // a packet with a gap should be adjusting for dropped padding packet
    let ext_pkt = cycled(4, 22);
    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        translated(SequenceNumberOrdering::Gap, 65536 + 3)
    );
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 4);
    assert_eq!(r.ext_last_sn, 65536 + 3);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(1));

    // ensure missing sequence number has correct cached offset
    assert_eq!(r.sn_range_map.get_value(65536 + 3), Ok(1));

    // another contiguous padding only packet should be dropped
    let ext_pkt = cycled(5, 0);
    let err = r
        .update_and_get_sn_ts(&ext_pkt, ext_pkt.marker)
        .unwrap_err();
    assert_eq!(err, Error::PaddingOnlyPacket);
    assert_eq!(err.sn_ordering(), Some(SequenceNumberOrdering::Contiguous));
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 5);
    assert_eq!(r.ext_last_sn, 65536 + 3);
    assert!(r.sn_range_map.get_value(r.ext_highest_incoming_sn).is_err());

    // a packet with a gap should be adjusting for dropped packets
    let ext_pkt = cycled(7, 22);
    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        translated(SequenceNumberOrdering::Gap, 65536 + 5)
    );
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 7);
    assert_eq!(r.ext_last_sn, 65536 + 5);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(2));

    // ensure missing sequence number has correct cached offset
    assert_eq!(r.sn_range_map.get_value(65536 + 3), Ok(1));
    assert_eq!(r.sn_range_map.get_value(65536 + 6), Ok(2));

    // check the missing packets
    let ext_pkt = cycled(6, 0);
    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        translated(SequenceNumberOrdering::OutOfOrder, 65536 + 4)
    );
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 7);
    assert_eq!(r.ext_last_sn, 65536 + 5);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(2));

    let ext_pkt = cycled(3, 0);
    let tp = r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert_eq!(
        go_fields(tp),
        translated(SequenceNumberOrdering::OutOfOrder, 65536 + 2)
    );
    assert_eq!(r.ext_highest_incoming_sn, 65536 + 7);
    assert_eq!(r.ext_last_sn, 65536 + 5);
    assert_eq!(r.sn_range_map.get_value(r.ext_highest_incoming_sn), Ok(2));
}

#[test]
fn test_update_and_get_padding_sn_ts() {
    let mut r = RtpMunger::new();

    let first = params(23333, 20);
    let ext_pkt = packet(first);
    r.set_last_sn_ts(&ext_pkt);

    // getting padding without forcing marker should fail
    assert_eq!(
        r.update_and_get_padding_sn_ts(10, 10, 5, false, 0),
        Err(Error::PaddingNotOnFrameBoundary)
    );

    // forcing a marker should not error out.
    // And timestamp on first padding should be the same as the last one.
    let num_padding = 10_u64;
    let clock_rate = 10_u64;
    let frame_rate = 5_u64;
    let expected: Vec<SnTs> = (0..num_padding)
        .map(|i| SnTs {
            ext_sequence_number: u64::from(first.sequence_number) + i + 1,
            ext_timestamp: u64::from(first.timestamp) + (i * clock_rate).div_ceil(frame_rate),
        })
        .collect();
    let snts = r
        .update_and_get_padding_sn_ts(10, 10, 5, true, ext_pkt.ext_timestamp)
        .unwrap();
    assert_eq!(snts, expected);

    // now that there is a marker, timestamp should jump on first padding when asked again
    let last_timestamp = snts.last().unwrap().ext_timestamp;
    let expected: Vec<SnTs> = (0..num_padding)
        .map(|i| SnTs {
            ext_sequence_number: u64::from(first.sequence_number) + num_padding + i + 1,
            ext_timestamp: last_timestamp + ((i + 1) * clock_rate).div_ceil(frame_rate),
        })
        .collect();
    let snts = r
        .update_and_get_padding_sn_ts(10, 10, 5, false, last_timestamp)
        .unwrap();
    assert_eq!(snts, expected);
}

#[test]
fn test_is_on_frame_boundary() {
    let mut r = RtpMunger::new();

    let ext_pkt = packet(params(23333, 20));
    r.set_last_sn_ts(&ext_pkt);

    // send it through
    r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert!(!r.is_on_frame_boundary());

    // packet with RTP marker
    let ext_pkt = packet(Params {
        marker: true,
        ..params(23334, 20)
    });

    // send it through
    r.update_and_get_sn_ts(&ext_pkt, ext_pkt.marker).unwrap();
    assert!(r.is_on_frame_boundary());
}

#[test]
fn test_out_of_order_packet_mapping_to_last_sent_is_duplicate() {
    let mut r = RtpMunger::new();
    let plain = |sequence_number, payload_size| {
        packet(Params {
            sequence_number,
            payload_size,
            ..Params::default()
        })
    };
    r.set_last_sn_ts(&plain(100, 10));

    let ext_pkt = plain(101, 10);
    r.update_and_get_sn_ts(&ext_pkt, false).unwrap();

    // padding only packet is dropped, last sent stays at 101
    assert_eq!(
        r.update_and_get_sn_ts(&plain(102, 0), false),
        Err(Error::PaddingOnlyPacket)
    );

    // repeat of last sent packet arrives behind the padding packet
    let err = r.update_and_get_sn_ts(&ext_pkt, false).unwrap_err();
    assert_eq!(err, Error::DuplicatePacket);
    assert_eq!(err.sn_ordering(), Some(SequenceNumberOrdering::Duplicate));
}
