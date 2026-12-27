//! Our own tests at the limits: the 16, 32 and 64 bit wraps, the size of the range map, padding
//! and the states the counters name. Not a port; each expected value is worked out from the Go
//! line named beside it.

#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::{
    Counters, Error, RtpMunger, RtpMungerSeed, SequenceNumberOrdering, SnTs, TranslationParamsRtp,
};
use crate::packet::PacketInfo;

fn pkt(ext_sequence_number: u64, ext_timestamp: u64, payload_size: usize) -> PacketInfo<'static> {
    static PAYLOAD: [u8; 8] = [0; 8];
    PacketInfo {
        ext_sequence_number,
        ext_timestamp,
        ssrc: 1,
        payload_type: 96,
        marker: false,
        payload: PAYLOAD.get(..payload_size).unwrap(),
        spatial: 0,
        temporal: 0,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

fn media(sn: u64) -> PacketInfo<'static> {
    pkt(sn, 1000, 8)
}

fn padding(sn: u64) -> PacketInfo<'static> {
    pkt(sn, 1000, 0)
}

/// A munger that has forwarded the packet `start`.
fn started_at(start: u64) -> RtpMunger {
    let mut r = RtpMunger::new();
    r.set_last_sn_ts(&media(start));
    r.update_and_get_sn_ts(&media(start), false).unwrap();
    r
}

fn forward(r: &mut RtpMunger, sn: u64) -> TranslationParamsRtp {
    r.update_and_get_sn_ts(&media(sn), false).unwrap()
}

fn out_of(tp: TranslationParamsRtp) -> (SequenceNumberOrdering, u64) {
    (tp.sn_ordering, tp.ext_sequence_number)
}

const CACHE_MISS: Result<TranslationParamsRtp, Error> =
    Err(Error::OutOfOrderSequenceNumberCacheMiss);

#[test]
fn starts_at_extended_zero() {
    let mut r = RtpMunger::new();
    r.set_last_sn_ts(&media(0));
    // rtpmunger.go:123-126, both numbers before the first wrap to the top
    assert_eq!(r.ext_highest_incoming_sn, u64::MAX);
    assert_eq!(r.ext_second_last_sn, u64::MAX);
    assert_eq!(
        out_of(forward(&mut r, 0)),
        (SequenceNumberOrdering::Contiguous, 0)
    );
    assert_eq!(
        out_of(forward(&mut r, 1)),
        (SequenceNumberOrdering::Contiguous, 1)
    );
    assert_eq!(r.counters(), Counters::default());
}

#[test]
fn a_packet_before_zero_is_found_in_the_open_range() {
    let mut r = started_at(0);
    // rangemap.go:163 finds u64::MAX at or after the start 0, rtpmunger.go:221 rejects it
    assert_eq!(r.update_and_get_sn_ts(&media(u64::MAX), false), CACHE_MISS);
    assert_eq!(r.counters().unexpected_ordering, 1);
}

#[test]
fn a_dropped_first_packet_cannot_roll_back() {
    let mut r = started_at(0);
    r.packet_dropped(&media(0));
    // rtpmunger.go:156, the first packet leaves last and second last equal
    assert_eq!(r.counters().cannot_roll_back, 1);
    assert_eq!(r.ext_last_sn, 0);
    assert_eq!(out_of(forward(&mut r, 1)).1, 0);
}

#[test]
fn padding_as_the_first_packet_at_zero_and_one() {
    for start in [0, 1] {
        let mut r = RtpMunger::new();
        r.set_last_sn_ts(&media(start));
        assert_eq!(
            r.update_and_get_sn_ts(&padding(start), false),
            Err(Error::PaddingOnlyPacket)
        );
        // rtpmunger.go:247, the open range moves up and the number is reused
        assert_eq!(r.sn_offset, 1);
        assert_eq!(out_of(forward(&mut r, start + 1)).1, start);
    }
}

#[test]
fn the_extended_number_wraps_at_64_bits() {
    let mut r = started_at(u64::MAX - 1);
    assert_eq!(
        r.update_and_get_sn_ts(&padding(u64::MAX), false),
        Err(Error::PaddingOnlyPacket)
    );
    // rtpmunger.go:172, 0 - u64::MAX is a difference of 1
    assert_eq!(
        out_of(forward(&mut r, 0)),
        (SequenceNumberOrdering::Contiguous, u64::MAX)
    );
}

#[test]
fn a_difference_of_half_the_range_counts_as_old() {
    let mut r = started_at(10);
    // rtpmunger.go:172, 2^63 + 1 as int64 is negative
    assert_eq!(
        r.update_and_get_sn_ts(&media(10 + (1 << 63)), false),
        CACHE_MISS
    );
    assert_eq!(r.ext_highest_incoming_sn, 10);
    assert_eq!(r.counters().unexpected_ordering, 1);
}

#[test]
fn a_first_number_above_16_bits_starts_below_65536_on_the_wire() {
    for (start, wire) in [(70_000, 4_464), ((1 << 32) + 5, 5)] {
        let mut r = RtpMunger::new();
        r.set_last_sn_ts(&media(start));
        let tp = forward(&mut r, start);
        assert_eq!(tp.ext_sequence_number, start);
        assert_eq!(tp.wire_sequence_number, wire);
        assert_eq!(forward(&mut r, start + 1).wire_sequence_number, wire + 1);
        let tp = forward(&mut r, start + 70_000);
        assert_eq!(tp.wire_sequence_number, wire + 70_000);
        assert_eq!(r.wire_sequence_number(start + 70_000), wire + 70_000);
        let late = forward(&mut r, start + 69_999);
        assert_eq!(late.wire_sequence_number, wire + 69_999);
    }
}

#[test]
fn the_wire_number_counts_on_over_16_and_32_bits() {
    for start in [65_534, (1 << 32) - 2] {
        let mut r = RtpMunger::new();
        r.set_last_sn_ts(&media(start));
        for i in 0..4 {
            let tp = forward(&mut r, start + i);
            assert_eq!(tp.ext_sequence_number, start + i);
            assert_eq!(tp.wire_sequence_number, 65_534 + i);
        }
    }
}

#[test]
fn padding_that_goes_out_first_sets_the_wire_base() {
    let mut r = RtpMunger::new();
    r.set_last_sn_ts(&media(65_535));
    let snts = r
        .update_and_get_padding_sn_ts(2, 90_000, 30, true, 1000)
        .unwrap();
    assert_eq!(snts.first().unwrap().ext_sequence_number, 65_536);
    assert_eq!(r.wire_sequence_number(65_536), 0);
    assert_eq!(r.wire_sequence_number(65_537), 1);
}

#[test]
fn a_late_packet_below_the_wire_base_keeps_its_low_16_bits() {
    // Without set_last_sn_ts the range map starts at 0 (rtpmunger.go:76), so it answers for
    // numbers older than the first one forwarded. forwarder.go never uses a munger that way.
    let mut r = RtpMunger::new();
    assert_eq!(forward(&mut r, 65_541).wire_sequence_number, 5);
    // rtpmunger.go:207-245, the offset is 0
    let late = forward(&mut r, 65_000);
    assert_eq!(out_of(late), (SequenceNumberOrdering::OutOfOrder, 65_000));
    assert_eq!(late.wire_sequence_number, 65_000);
    // the base stays where it was
    assert_eq!(forward(&mut r, 65_542).wire_sequence_number, 6);
}

#[test]
fn the_wire_number_counts_on_over_the_64_bit_wrap() {
    let mut r = RtpMunger::new();
    let start = u64::MAX - 1;
    r.set_last_sn_ts(&media(start));
    for i in 0..4 {
        let tp = forward(&mut r, start.wrapping_add(i));
        assert_eq!(tp.ext_sequence_number, start.wrapping_add(i));
        assert_eq!(tp.wire_sequence_number, 65_534 + i);
    }
}

#[test]
fn a_gap_over_the_16_bit_wrap() {
    let mut r = started_at(65_533);
    assert_eq!(
        r.update_and_get_sn_ts(&padding(65_534), false),
        Err(Error::PaddingOnlyPacket)
    );
    assert_eq!(
        out_of(forward(&mut r, 65_538)),
        (SequenceNumberOrdering::Gap, 65_537)
    );
    // rtpmunger.go:207-245, the late one gets the offset of its range
    assert_eq!(
        out_of(forward(&mut r, 65_536)),
        (SequenceNumberOrdering::OutOfOrder, 65_535)
    );
    // the dropped one has no offset
    assert_eq!(r.update_and_get_sn_ts(&media(65_534), false), CACHE_MISS);
    assert_eq!(r.counters(), Counters::default());
}

#[test]
fn a_reorder_over_the_16_bit_wrap() {
    let mut r = started_at(65_534);
    assert_eq!(
        out_of(forward(&mut r, 65_536)),
        (SequenceNumberOrdering::Gap, 65_536)
    );
    assert_eq!(
        out_of(forward(&mut r, 65_535)),
        (SequenceNumberOrdering::OutOfOrder, 65_535)
    );
    assert_eq!(r.ext_last_sn, 65_536);
}

#[test]
fn a_dropped_packet_at_the_16_bit_wrap() {
    let mut r = started_at(65_534);
    forward(&mut r, 65_535);
    forward(&mut r, 65_536);
    r.packet_dropped(&media(65_536));
    assert_eq!(r.ext_last_sn, 65_535);
    assert_eq!(
        out_of(forward(&mut r, 65_537)),
        (SequenceNumberOrdering::Contiguous, 65_536)
    );
    assert_eq!(r.update_and_get_sn_ts(&media(65_536), false), CACHE_MISS);
    assert_eq!(r.counters(), Counters::default());
}

#[test]
fn a_change_of_source_at_the_16_bit_wrap() {
    let mut r = RtpMunger::new();
    r.set_last_sn_ts(&pkt(65_534, 1000, 8));
    r.update_and_get_sn_ts(&pkt(65_534, 1000, 8), false)
        .unwrap();
    r.update_and_get_sn_ts(&pkt(65_535, 2000, 8), true).unwrap();

    r.update_sn_ts_offsets(&pkt(500, 9000, 8), 1, 3000);
    // rtpmunger.go:138, 500 - 65535 - 1 wraps below zero
    assert_eq!(r.sn_offset, 500_u64.wrapping_sub(65_536));
    assert_eq!(r.get_ts_offset(), 4000);
    let tp = r.update_and_get_sn_ts(&pkt(500, 9000, 8), false).unwrap();
    assert_eq!(out_of(tp), (SequenceNumberOrdering::Contiguous, 65_536));
    assert_eq!(tp.ext_timestamp, 5000);
    assert_eq!(tp.wire_sequence_number, 65_536);
    assert_eq!(r.get_ext_last_timestamp(), 5000);
}

#[test]
fn the_range_map_keeps_100_closed_ranges() {
    // rtpmunger.go:76 and rangemap.go:196-200
    for drops in [99_u64, 100, 101] {
        let mut r = started_at(1000);
        for i in 0..drops {
            assert_eq!(
                r.update_and_get_sn_ts(&padding(1001 + 2 * i), false),
                Err(Error::PaddingOnlyPacket)
            );
            forward(&mut r, 1002 + 2 * i);
        }
        let ranges = r.debug_state().sn_range_map.ranges;
        assert_eq!(ranges.len() as u64, (drops + 1).min(101));
        let oldest = r.update_and_get_sn_ts(&media(1000), false);
        if drops <= 100 {
            assert_eq!(
                out_of(oldest.unwrap()),
                (SequenceNumberOrdering::OutOfOrder, 1000)
            );
        } else {
            assert_eq!(oldest, CACHE_MISS);
        }
        assert_eq!(out_of(forward(&mut r, 1002)).1, 1001);
        assert_eq!(r.counters(), Counters::default());
    }
}

#[test]
fn a_drop_takes_back_the_timestamp_and_the_marker() {
    let mut r = started_at(100);
    r.update_and_get_sn_ts(&pkt(101, 4000, 8), true).unwrap();
    r.update_and_get_sn_ts(&pkt(102, 7000, 8), false).unwrap();
    r.packet_dropped(&media(102));
    // rtpmunger.go:164-168
    assert_eq!(r.get_ext_last_timestamp(), 4000);
    assert!(r.is_on_frame_boundary());
}

#[test]
fn a_late_packet_takes_the_timestamp_offset_of_now() {
    let mut r = started_at(100);
    // rtpmunger.go:135-141: offsets of 500 - 100 - 1 and 9000 - 1000 - 3000
    r.update_sn_ts_offsets(&pkt(500, 9000, 8), 1, 3000);
    r.update_and_get_sn_ts(&pkt(500, 9000, 8), false).unwrap();
    r.update_and_get_sn_ts(&pkt(502, 9600, 8), false).unwrap();
    let late = r.update_and_get_sn_ts(&pkt(501, 9300, 8), false).unwrap();
    // rtpmunger.go:240-244
    assert_eq!(out_of(late), (SequenceNumberOrdering::OutOfOrder, 102));
    assert_eq!(late.ext_timestamp, 4300);
    assert_eq!(r.get_ext_last_timestamp(), 4600);
}

#[test]
fn media_after_padding_follows_the_padding() {
    let mut r = started_at(100);
    r.update_and_get_sn_ts(&media(101), true).unwrap();
    r.update_and_get_padding_sn_ts(3, 90_000, 30, false, 1000)
        .unwrap();
    r.update_and_get_padding_sn_ts(2, 90_000, 30, false, 10_000)
        .unwrap();
    // rtpmunger.go:326-327: the second run lowers the open range again, rangemap.go:97-100
    assert_eq!(r.sn_offset, 0_u64.wrapping_sub(5));
    let tp = r.update_and_get_sn_ts(&pkt(102, 5000, 8), false).unwrap();
    assert_eq!(out_of(tp), (SequenceNumberOrdering::Contiguous, 107));
    // rtpmunger.go:335, the padding moved the last timestamp 15000 on
    assert_eq!(tp.ext_timestamp, 20_000);
    // a packet from before the padding keeps the offset it had
    assert_eq!(
        out_of(forward(&mut r, 101)),
        (SequenceNumberOrdering::OutOfOrder, 101)
    );
}

#[test]
fn padding_only_packets_in_and_out_of_order() {
    let mut r = started_at(100);
    // after a gap it is forwarded, rtpmunger.go:173
    let tp = r.update_and_get_sn_ts(&padding(102), false).unwrap();
    assert_eq!(out_of(tp), (SequenceNumberOrdering::Gap, 102));
    // late it is forwarded too, rtpmunger.go:207
    let tp = r.update_and_get_sn_ts(&padding(101), false).unwrap();
    assert_eq!(out_of(tp), (SequenceNumberOrdering::OutOfOrder, 101));
    // a repeat of the newest, rtpmunger.go:259
    assert_eq!(
        r.update_and_get_sn_ts(&padding(102), false),
        Err(Error::DuplicatePacket)
    );
    // next in order it is dropped, rtpmunger.go:245
    assert_eq!(
        r.update_and_get_sn_ts(&padding(103), false),
        Err(Error::PaddingOnlyPacket)
    );
    assert_eq!(out_of(forward(&mut r, 104)).1, 103);
}

#[test]
fn a_second_drop_of_one_packet_is_counted() {
    let mut r = started_at(100);
    forward(&mut r, 101);
    r.packet_dropped(&media(101));
    r.packet_dropped(&media(101));
    // rtpmunger.go:156 and :161
    assert_eq!(
        r.counters(),
        Counters {
            cannot_roll_back: 1,
            exclude_range: 1,
            ..Counters::default()
        }
    );
}

#[test]
fn a_drop_after_padding_is_counted() {
    let mut r = started_at(100);
    r.update_and_get_sn_ts(&media(101), true).unwrap();
    r.update_and_get_padding_sn_ts(3, 90_000, 30, false, 1000)
        .unwrap();
    r.packet_dropped(&media(101));
    // rtpmunger.go:152 and :161, the open range already starts after 101
    assert_eq!(
        r.counters(),
        Counters {
            last_sn_mismatch: 1,
            exclude_range: 1,
            ..Counters::default()
        }
    );
}

#[test]
fn an_offset_that_cannot_be_read_is_zero() {
    let mut r = started_at(100);
    forward(&mut r, 101);
    r.sn_range_map.clear_and_reset_value(500, 7);
    r.sn_offset = 9;
    r.update_sn_offset();
    // rtpmunger.go:351-355
    assert_eq!(r.sn_offset, 0);
    assert_eq!(r.counters().sn_offset, 1);
}

#[test]
fn the_key_frame_window_closes_after_2000() {
    for (sn, open) in [(2100, true), (2101, false)] {
        let mut r = RtpMunger::new();
        r.set_last_sn_ts(&media(100));
        let key = PacketInfo {
            is_key_frame: true,
            ..media(100)
        };
        r.update_and_get_sn_ts(&key, false).unwrap();
        assert!(r.is_in_rtx_gate_region);
        forward(&mut r, sn);
        // rtpmunger.go:196
        assert_eq!(r.is_in_rtx_gate_region, open);
        assert_eq!(r.ext_rtx_gate_sn, 100);
    }
}

#[test]
fn no_padding_asked_changes_nothing() {
    let mut r = started_at(100);
    let before = r.debug_state();
    assert_eq!(
        r.update_and_get_padding_sn_ts(0, 90_000, 30, false, 0),
        Ok(Vec::new())
    );
    assert_eq!(r.debug_state(), before);
}

#[test]
fn padding_without_a_frame_rate_repeats_the_last_timestamp() {
    let mut r = started_at(100);
    let snts = r
        .update_and_get_padding_sn_ts(2, 90_000, 0, true, 50_000)
        .unwrap();
    let expected = [101, 102].map(|sn| SnTs {
        ext_sequence_number: sn,
        ext_timestamp: 1000,
    });
    assert_eq!(snts, expected);
    assert!(r.is_on_frame_boundary());
    assert_eq!(r.ext_second_last_sn, 101);
    assert_eq!(r.sn_offset, 0_u64.wrapping_sub(2));
}

#[test]
fn one_padding_packet_keeps_the_timestamp_before_it() {
    let mut r = started_at(100);
    r.update_and_get_sn_ts(&pkt(101, 4000, 8), true).unwrap();
    r.update_and_get_padding_sn_ts(1, 90_000, 30, false, 8000)
        .unwrap();
    // rtpmunger.go:329-333
    assert_eq!(r.ext_second_last_ts, 4000);
    assert_eq!(r.ext_last_ts, 11_000);
    assert_eq!(r.ts_offset, 0_u64.wrapping_sub(7000));
    assert!(r.second_last_marker);
}

#[test]
fn padding_ticks_wrap_at_32_bits_and_never_go_back() {
    let mut r = started_at(100);
    r.update_and_get_sn_ts(&media(101), true).unwrap();
    let snts = r
        .update_and_get_padding_sn_ts(2, u32::MAX, 1, false, 5000)
        .unwrap();
    // rtpmunger.go:315-319: 2 * (2^32 - 1) wraps to 2^32 - 2, behind the one before
    let timestamps: Vec<u64> = snts.iter().map(|v| v.ext_timestamp).collect();
    assert_eq!(timestamps, [5000 + (1 << 32) - 1, 5000 + (1 << 32)]);
}

#[test]
fn a_padding_count_out_of_range_is_invalid() {
    let mut r = started_at(100);
    let before = r.debug_state();
    assert_eq!(
        r.update_and_get_padding_sn_ts(usize::MAX, 90_000, 30, true, 0),
        Err(Error::Invalid)
    );
    assert_eq!(r.debug_state(), before);
}

#[test]
fn a_seeded_munger_goes_on_from_the_seed() {
    let mut r = RtpMunger::new();
    r.seed_state(&RtpMungerSeed {
        ext_last_sequence_number: 70_000,
        ext_second_last_sequence_number: 69_999,
        ext_last_timestamp: 5000,
        ext_second_last_timestamp: 4000,
        last_marker: true,
        second_last_marker: false,
    });
    assert_eq!(r.ext_second_last_sn, 69_999);
    assert_eq!(r.ext_second_last_ts, 4000);
    assert!(r.is_on_frame_boundary());
    assert!(!r.second_last_marker);
    r.update_sn_ts_offsets(&media(10), 1, 1);
    let tp = forward(&mut r, 10);
    assert_eq!((tp.ext_sequence_number, tp.ext_timestamp), (70_001, 5001));
    assert_eq!(tp.wire_sequence_number, 4_465);
}
