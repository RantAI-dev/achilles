//! Our own tests of the send clock. LiveKit has none for the functions it is ported from; each
//! value is worked out from the Go lines named next to it.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{RtpConverter, SendClock, SentPacket};
use crate::forwarder::SenderReport;

const SECOND: i64 = 1_000_000_000;
const NOW: i64 = 50 * SECOND;

const SN: u64 = 1_000;

/// A packet with a payload, in order.
fn sent(time: i64, sn: u64, ts: u64) -> SentPacket {
    SentPacket {
        time,
        ext_sequence_number: sn,
        ext_timestamp: ts,
        has_payload: true,
        is_out_of_order: false,
    }
}

fn padding(time: i64, sn: u64, ts: u64) -> SentPacket {
    SentPacket {
        has_payload: false,
        ..sent(time, sn, ts)
    }
}

fn out_of_order(packet: SentPacket) -> SentPacket {
    SentPacket {
        is_out_of_order: true,
        ..packet
    }
}

fn new_clock() -> SendClock {
    let mut clock = SendClock::new();
    clock.set_clock_rate(90_000);
    clock
}

fn started() -> SendClock {
    let mut clock = new_clock();
    clock.on_packet(NOW, &sent(NOW, SN, 1_000_000));
    clock
}

/// A report received at `at` that says the source had `rtp` then.
fn report(at: i64, rtp: u64) -> SenderReport {
    SenderReport {
        rtp_timestamp_ext: rtp,
        at,
        at_adjusted: at,
        ..SenderReport::default()
    }
}

#[test]
fn the_ratio_is_reduced_by_ten_three_and_two() {
    // rtpconverter.go:24-34
    let ratio = |rate| {
        let converter = RtpConverter::new(rate);
        (converter.ts, converter.rtp)
    };
    assert_eq!(ratio(90_000), (100_000, 9));
    assert_eq!(ratio(48_000), (62_500, 3));
    assert_eq!(ratio(44_100), (10_000_000, 441));
    assert_eq!(ratio(0), (1, 0));
}

#[test]
fn a_conversion_cuts_towards_zero_and_wraps() {
    // rtpconverter.go:55-57
    let converter = RtpConverter::new(90_000);
    assert_eq!(converter.to_rtp_ext(SECOND), 90_000);
    // 11_111 ns is 0.99999 ticks, 11_112 ns is 1.00008
    assert_eq!(converter.to_rtp_ext(11_111), 0);
    assert_eq!(converter.to_rtp_ext(11_112), 1);
    assert_eq!(converter.to_rtp_ext(-11_111), 0);
    assert_eq!(converter.to_rtp_ext(-11_112), u64::MAX);
    // 2^60 * 9 is 2^63 + 2^60, as an int64 -7 * 2^60; divided by 100_000
    assert_eq!(
        converter.to_rtp_ext(1 << 60).cast_signed(),
        -80_704_505_322_479
    );
    // rtpconverter.go:44-49
    assert_eq!(converter.to_duration_ext(90_000), SECOND);
    assert_eq!(converter.to_duration_ext(1), 11_111);
    assert_eq!(RtpConverter::new(0).to_duration_ext(7), 0);
}

#[test]
fn nothing_is_expected_before_the_first_packet() {
    // rtpstats_sender.go:509, a stream without a clock rate does not start
    let mut clock = SendClock::new();
    clock.on_packet(NOW, &sent(NOW, SN, 1));
    assert_eq!(clock.expected_rtp_timestamp(NOW), None);
    // rtpstats_sender.go:855-858
    clock.set_clock_rate(90_000);
    assert_eq!(clock.expected_rtp_timestamp(NOW), None);
    assert_eq!(clock.debug_state(), new_clock().debug_state());
}

#[test]
fn padding_does_not_start_the_stream() {
    // rtpstats_sender.go:514-517
    let mut clock = new_clock();
    clock.on_packet(NOW - SECOND, &padding(NOW - SECOND, SN - 1, 999_000));
    assert_eq!(clock.debug_state(), new_clock().debug_state());
    clock.on_packet(NOW, &sent(NOW, SN, 1_000_000));
    assert_eq!(clock.debug_state(), started().debug_state());
}

#[test]
fn a_packet_out_of_order_starts_the_stream_without_a_first_time() {
    // rtpstats_sender.go:519-528 and 544-549
    let mut clock = new_clock();
    clock.on_packet(NOW, &out_of_order(sent(NOW, SN, 1_000_000)));
    assert_eq!(clock.debug_state().start_time, Some(NOW));
    assert_eq!(clock.debug_state().first_time, None);
    assert_eq!(clock.debug_state().ext_start_ts, Some(1_000_000));
    assert_eq!(clock.expected_rtp_timestamp(NOW), None);

    // the next one in order gives the time, padding too
    let later = NOW + SECOND;
    clock.on_packet(later, &padding(later, SN + 1, 1_003_000));
    assert_eq!(clock.debug_state().start_time, Some(NOW));
    assert_eq!(clock.debug_state().first_time, Some(later));
    assert_eq!(clock.expected_rtp_timestamp(later), Some(1_000_000));
}

#[test]
fn a_clock_may_start_at_0() {
    let mut clock = new_clock();
    clock.on_packet(0, &sent(0, SN, 1_000_000));
    assert_eq!(clock.debug_state().first_time, Some(0));
    assert_eq!(clock.expected_rtp_timestamp(0), Some(1_000_000));

    clock.on_packet(SECOND, &sent(SECOND, SN + 1, 1_090_000));
    assert_eq!(clock.debug_state().first_time, Some(0));
    assert_eq!(clock.expected_rtp_timestamp(SECOND), Some(1_090_000));
}

#[test]
fn the_expected_timestamp_grows_with_the_time() {
    // rtpstats_sender.go:860-861
    let clock = started();
    assert_eq!(clock.expected_rtp_timestamp(NOW), Some(1_000_000));
    assert_eq!(clock.expected_rtp_timestamp(NOW + SECOND), Some(1_090_000));
    // before the first packet it goes back
    assert_eq!(clock.expected_rtp_timestamp(NOW - SECOND), Some(910_000));
}

#[test]
fn the_first_packet_counts_from_its_arrival_and_the_start_from_now() {
    // rtpstats_sender.go:521 and 548
    let mut clock = new_clock();
    clock.on_packet(NOW, &sent(NOW - SECOND, SN, 1_000_000));
    assert_eq!(clock.debug_state().start_time, Some(NOW));
    assert_eq!(clock.debug_state().first_time, Some(NOW - SECOND));
    assert_eq!(clock.expected_rtp_timestamp(NOW), Some(1_090_000));

    // rtpstats_base.go:456, the two minutes count from the start
    let at = NOW + 120 * SECOND;
    let ts = 1_000_000 + 122 * 90_000;
    clock.maybe_adjust_first_packet_time(at, &report(at, ts), 0);
    assert_eq!(clock.debug_state().first_time, Some(NOW - 2 * SECOND));
}

#[test]
fn only_the_first_packet_sets_the_start() {
    // rtpstats_sender.go:513 and 544
    let mut clock = started();
    clock.on_packet(NOW + SECOND, &sent(NOW + SECOND, SN + 1, 1_000_001));
    assert_eq!(clock.debug_state(), started().debug_state());
}

#[test]
fn an_older_timestamp_moves_the_start_timestamp_alone() {
    // rtpstats_sender.go:635-643
    let late = NOW + SECOND;
    let mut clock = started();
    clock.on_packet(late, &out_of_order(sent(late, SN - 1, 999_000)));
    assert_eq!(clock.expected_rtp_timestamp(NOW), Some(999_000));
    assert_eq!(clock.debug_state().first_time, Some(NOW));

    // a later number with an older time does it too, padding or not
    let mut clock = started();
    clock.on_packet(late, &padding(late, SN + 1, 999_000));
    assert_eq!(clock.expected_rtp_timestamp(NOW), Some(999_000));
}

#[test]
fn padding_from_before_the_first_packet_moves_nothing() {
    // rtpstats_sender.go:569-573
    let late = NOW + SECOND;
    let mut clock = started();
    clock.on_packet(late, &out_of_order(padding(late, SN - 1, 999_000)));
    assert_eq!(clock.debug_state(), started().debug_state());

    // rtpstats_sender.go:575-596: an older packet with a payload becomes the first one
    clock.on_packet(late, &out_of_order(sent(late, SN - 3, 990_000)));
    clock.on_packet(late, &out_of_order(padding(late, SN - 2, 980_000)));
    assert_eq!(clock.expected_rtp_timestamp(NOW), Some(980_000));
}

#[test]
fn a_new_clock_rate_counts_from_the_same_start() {
    // rtpstats_base.go:290-293
    let mut clock = started();
    clock.set_clock_rate(48_000);
    assert_eq!(clock.expected_rtp_timestamp(NOW + SECOND), Some(1_048_000));
    clock.set_clock_rate(0);
    assert_eq!(clock.expected_rtp_timestamp(NOW + SECOND), None);
}

#[test]
fn a_report_moves_a_late_first_packet_back() {
    // rtpstats_base.go:466-488: one second after the first packet the source is 99_000 ticks past
    // it, 1.1 s, so the first packet was 0.1 s late
    let mut clock = started();
    let at = NOW + SECOND;
    clock.maybe_adjust_first_packet_time(at, &report(at, 7_099_000), 6_000_000);
    assert_eq!(clock.debug_state().first_time, Some(NOW - SECOND / 10));
    assert_eq!(clock.debug_state().start_time, Some(NOW));
    assert_eq!(clock.expected_rtp_timestamp(at), Some(1_099_000));

    // rtpstats_base.go:466-467, the time since the report came in counts
    let mut clock = started();
    clock.maybe_adjust_first_packet_time(at + SECOND, &report(at, 1_099_000), 0);
    assert_eq!(clock.debug_state().first_time, Some(NOW - SECOND / 10));
}

#[test]
fn a_report_never_moves_the_first_packet_forward() {
    // rtpstats_base.go:480
    let mut clock = started();
    let at = NOW + SECOND;
    clock.maybe_adjust_first_packet_time(at, &report(at, 1_080_000), 0);
    // rtpstats_base.go:469-472, before the start
    clock.maybe_adjust_first_packet_time(at, &report(at, 999_999), 0);
    assert_eq!(clock.debug_state(), started().debug_state());
}

#[test]
fn a_move_of_more_than_fifteen_seconds_is_ignored() {
    // rtpstats_base.go:481
    let at = NOW + SECOND;
    let mut clock = started();
    clock.maybe_adjust_first_packet_time(at, &report(at, 1_000_000 + 16 * 90_000 + 9), 0);
    assert_eq!(clock.debug_state(), started().debug_state());
    clock.maybe_adjust_first_packet_time(at, &report(at, 1_000_000 + 16 * 90_000), 0);
    assert_eq!(clock.debug_state().first_time, Some(NOW - 15 * SECOND));
}

#[test]
fn two_minutes_after_the_start_no_report_counts() {
    // rtpstats_base.go:456
    let late = NOW + 120 * SECOND;
    // one second more than the 120 that passed
    let ts = 1_000_000 + 121 * 90_000;
    let mut clock = started();
    clock.maybe_adjust_first_packet_time(late + 1, &report(late + 1, ts), 0);
    assert_eq!(clock.debug_state(), started().debug_state());
    clock.maybe_adjust_first_packet_time(late, &report(late, ts), 0);
    assert_eq!(clock.debug_state().first_time, Some(NOW - SECOND));
}
