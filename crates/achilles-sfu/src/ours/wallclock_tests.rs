//! Every expected value is worked out by hand from the times of the test. The publisher's NTP
//! clock is 5,000 s ahead of the server's, times are in milliseconds unless a name says otherwise.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "tests"
)]

use super::*;

const MS: i64 = 1_000_000;
const AHEAD: i64 = 5_000_000;

const SOUND: u32 = 1;
const HIGH: u32 = 2;
const LOW: u32 = 3;
const UNKNOWN: u32 = 9;

/// The NTP time closest to `nanos`.
fn ntp(nanos: i64) -> u64 {
    let seconds = (nanos / SECOND) as u64;
    let rest = (nanos % SECOND) as u64;
    (seconds << 32) | (((rest << 32) + 500_000_000) / 1_000_000_000)
}

fn report_nanos(rtp: u32, ntp_nanos: i64, at: MonoNanos) -> SenderReport {
    SenderReport {
        rtp_timestamp: rtp,
        rtp_timestamp_ext: u64::from(rtp),
        ntp_timestamp: ntp(ntp_nanos),
        at,
        // must not be read
        at_adjusted: at + 777 * MS,
        packets: 0,
        octets: 0,
    }
}

/// The report for the moment `captured`, which is on the server's clock.
fn report(rtp: u32, captured: i64, at: i64) -> SenderReport {
    report_nanos(rtp, (captured + AHEAD) * MS, at * MS)
}

fn packet_nanos(ssrc: u32, ext_timestamp: u64, arrival: MonoNanos) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: 1,
        ext_timestamp,
        ssrc,
        payload_type: 96,
        marker: false,
        payload: &[1],
        spatial: 0,
        temporal: 0,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival,
    }
}

fn get(w: &mut PublisherWallclock, ssrc: u32, rtp: u64, arrival: i64) -> i64 {
    w.wallclock_for(&packet_nanos(ssrc, rtp, arrival * MS))
}

fn get_late(w: &mut PublisherWallclock, ssrc: u32, rtp: u64, arrival: i64) -> i64 {
    w.wallclock_for(&PacketInfo {
        is_out_of_order: true,
        ..packet_nanos(ssrc, rtp, arrival * MS)
    })
}

/// All streams at 90,000 Hz with RTP time 0 at server time 0.
fn three_streams() -> PublisherWallclock {
    let mut w = PublisherWallclock::new();
    for ssrc in [SOUND, HIGH, LOW] {
        w.add_stream(ssrc, 90_000);
    }
    w
}

/// The offset above the difference of the two clocks, which is the delay it assumes.
fn delay(w: &PublisherWallclock) -> i64 {
    w.debug_state().offset.unwrap() + AHEAD * MS
}

fn stream(w: &PublisherWallclock, ssrc: u32) -> StreamState {
    w.debug_state().streams[&ssrc]
}

#[test]
fn sound_and_picture_of_one_moment_get_one_wallclock() {
    let mut w = PublisherWallclock::new();
    w.add_stream(SOUND, 48_000);
    w.add_stream(HIGH, 90_000);
    w.add_stream(LOW, 90_000);
    assert!(w.on_sender_report(SOUND, &report(48_000, 1000, 1020)));
    assert!(w.on_sender_report(HIGH, &report(900_000, 1000, 1060)));
    assert!(w.on_sender_report(LOW, &report(500_000, 1000, 1090)));

    assert_eq!(get(&mut w, SOUND, 96_000, 2020), 2020 * MS);
    assert_eq!(get(&mut w, HIGH, 990_000, 2060), 2020 * MS);

    // another layer
    assert_eq!(get(&mut w, SOUND, 144_000, 3020), 3020 * MS);
    assert_eq!(get(&mut w, LOW, 680_000, 3090), 3020 * MS);

    // the picture is muted for 20 s, the sound goes on
    for captured in (4000..24_000).step_by(20) {
        let rtp = captured as u64 * 48;
        let arrival = captured + 20;
        assert_eq!(get(&mut w, SOUND, rtp, arrival), arrival * MS);
    }
    assert_eq!(get(&mut w, SOUND, 1_152_000, 24_020), 24_020 * MS);
    assert_eq!(get(&mut w, HIGH, 2_970_000, 24_060), 24_020 * MS);
    assert_eq!(w.counters(), Counters::default());
}

// Rule 1

#[test]
fn the_first_report_sets_the_offset_and_a_slower_one_does_not() {
    let mut w = three_streams();
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1060)));
    assert_eq!(delay(&w), 60 * MS);
    assert!(w.on_sender_report(LOW, &report(90_000, 1000, 1090)));
    assert_eq!(delay(&w), 60 * MS);
}

#[test]
fn the_first_report_is_bounded_by_the_last_packet() {
    let mut w = three_streams();
    assert_eq!(get(&mut w, SOUND, 90_000, 1020), 1020 * MS);
    // The report took 60 ms, the packet before it 20.
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1060)));
    assert_eq!(delay(&w), 20 * MS);
}

#[test]
fn a_first_report_over_1_s_off_is_refused() {
    let with_packet = || {
        let mut w = three_streams();
        assert_eq!(get(&mut w, SOUND, 90_000, 1020), 1020 * MS);
        w
    };
    // 1 s after the arrival of the packet it speaks of
    let mut w = with_packet();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 2020)));
    assert_eq!(delay(&w), 20 * MS);

    let mut w = with_packet();
    let before = w.debug_state();
    assert!(!w.on_sender_report(SOUND, &report(90_000, 1000, 2021)));
    let counters = Counters {
        reports_refused: 1,
        ..Counters::default()
    };
    assert_eq!(w.debug_state(), WallclockState { counters, ..before });
    // the next one, of any stream
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1060)));
    assert_eq!(delay(&w), 60 * MS);
}

// Rule 2

#[test]
fn a_future_result_moves_every_stream() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1050)));
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1060)));
    assert_eq!(get(&mut w, HIGH, 180_000, 2060), 2050 * MS);
    // 10 ms on the way, the offset said 50
    assert_eq!(get(&mut w, SOUND, 270_000, 3010), 3010 * MS);
    assert_eq!(delay(&w), 10 * MS);
    assert_eq!(get(&mut w, HIGH, 270_000, 3060), 3010 * MS);
}

#[test]
fn a_faster_report_lowers_the_offset() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1050)));
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1030)));
    assert_eq!(get(&mut w, SOUND, 180_000, 2050), 2030 * MS);
}

// Rule 3

#[test]
fn the_offset_rises_by_the_smallest_margin_of_a_window() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(0, 0, 20)));
    // margins of 7, 4 and 9 ms
    assert_eq!(get(&mut w, SOUND, 90_000, 1027), 1020 * MS);
    assert_eq!(get(&mut w, SOUND, 450_000, 5024), 5020 * MS);
    // 10 s after the first packet to the nanosecond, so still in its window
    assert_eq!(get(&mut w, SOUND, 989_820, 11_027), 11_018 * MS);
    assert_eq!(delay(&w), 20 * MS);
    assert_eq!(get(&mut w, SOUND, 990_000, 11_028), 11_024 * MS);
    assert_eq!(delay(&w), 24 * MS);
    let window = w.debug_state().window.unwrap();
    assert_eq!(window.start, 11_028 * MS);
    assert_eq!(window.smallest_margin, 4 * MS);
}

#[test]
fn the_offset_rises_by_10_ms_at_most() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(0, 0, 20)));
    assert_eq!(get(&mut w, SOUND, 90_000, 1520), 1020 * MS);
    assert_eq!(get(&mut w, SOUND, 1_080_000, 12_520), 12_030 * MS);
    // one window ended, however long ago
    assert_eq!(get(&mut w, SOUND, 9_000_000, 100_520), 100_040 * MS);
}

#[test]
fn a_raise_never_passes_the_arrival() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(0, 0, 20)));
    assert_eq!(get(&mut w, SOUND, 90_000, 1028), 1020 * MS);
    // 8 ms up, and this packet has only 3 to give
    assert_eq!(get(&mut w, SOUND, 1_080_000, 12_023), 12_023 * MS);
    assert_eq!(delay(&w), 23 * MS);
    assert_eq!(w.debug_state().window.unwrap().smallest_margin, 0);
}

/// 8 hours of sound and picture whose publisher clock is wrong by `ppm`.
fn drift(ppm: i64) {
    let mut w = PublisherWallclock::new();
    w.add_stream(SOUND, 48_000);
    w.add_stream(HIGH, 90_000);
    let rtp = |clock: i64, rate: i128| (i128::from(clock) * rate / 1_000_000_000) as u64;
    for step in 0..8 * 60 * 60 * 10_i64 {
        let captured = step * 100 * MS;
        let clock = AHEAD * MS + captured + captured / 1_000_000 * ppm;
        // every fifth packet of the sound takes the fastest path
        let sound_delay = if step % 5 == 0 {
            20
        } else {
            20 + step * 7 % 30
        };
        let sound_arrival = captured + sound_delay * MS;
        let sound = w.wallclock_for(&packet_nanos(SOUND, rtp(clock, 48_000), sound_arrival));
        assert!(sound <= sound_arrival, "step {step}");
        if step % 50 == 0 {
            let at = captured + 50 * MS;
            let sound_report = report_nanos(rtp(clock, 48_000) as u32, clock, at);
            assert!(w.on_sender_report(SOUND, &sound_report));
            let picture_report = report_nanos(rtp(clock, 90_000) as u32, clock, at);
            assert!(w.on_sender_report(HIGH, &picture_report));
        }
        let arrival = captured + 60 * MS;
        let picture = w.wallclock_for(&packet_nanos(HIGH, rtp(clock, 90_000), arrival));
        assert!(picture <= arrival, "step {step}");
        if sound_delay == 20 {
            assert!(sound_arrival - sound <= 100 * MS, "step {step}");
        }
        // The first sound packet came before the first report.
        if step > 0 {
            assert!((sound - picture).abs() <= 10 * MS, "step {step}");
        }
    }
    assert_eq!(w.counters(), Counters::default());
}

#[test]
fn drift_of_200_ppm_for_8_hours_stays_bounded_when_the_clock_is_fast() {
    drift(200);
}

#[test]
fn drift_of_200_ppm_for_8_hours_stays_bounded_when_the_clock_is_slow() {
    drift(-200);
}

// Rule 4

#[test]
fn stream_without_report_gets_arrival() {
    let mut w = three_streams();
    assert_eq!(get(&mut w, HIGH, 90_000, 1060), 1060 * MS);
    assert_eq!(w.debug_state().offset, None);
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    let before = w.debug_state();
    assert_eq!(get(&mut w, HIGH, 180_000, 2060), 2060 * MS);
    // earlier than the offset allows, and that says nothing without a report
    assert_eq!(get(&mut w, HIGH, 270_000, 3001), 3001 * MS);
    let after = w.debug_state();
    assert_eq!(after.offset, before.offset);
    assert_eq!(after.window, None);
}

// Rules 5 and 6

#[test]
fn first_report_does_not_step_back() {
    let mut w = three_streams();
    assert_eq!(get(&mut w, HIGH, 90_000, 1080), 1080 * MS);
    assert!(w.on_sender_report(HIGH, &report(96_300, 1070, 1090)));
    assert_eq!(get(&mut w, HIGH, 92_970, 1113), 1080 * MS);
    assert_eq!(stream(&w, HIGH).floor, Some(1080 * MS));
    assert_eq!(get(&mut w, HIGH, 95_940, 1146), 1086 * MS);
    assert_eq!(stream(&w, HIGH).floor, None);
}

#[test]
fn without_a_floor_a_lower_offset_moves_results_back() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1100)));
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1100)));
    assert_eq!(get(&mut w, HIGH, 180_000, 2110), 2100 * MS);
    assert_eq!(get(&mut w, SOUND, 180_900, 2111), 2110 * MS);
    // 80 ms less delay than the offset said
    assert_eq!(get(&mut w, SOUND, 189_900, 2130), 2130 * MS);
    // only the first report of a stream sets a floor
    assert!(w.on_sender_report(HIGH, &report(180_000, 2000, 2140)));
    assert_eq!(get(&mut w, HIGH, 183_600, 2150), 2060 * MS);
    assert_eq!(get(&mut w, SOUND, 183_600, 2150), 2060 * MS);
}

// Rule 7

#[test]
fn late_packet_changes_no_state() {
    let mut w = three_streams();
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1020)));
    // starts no window
    assert_eq!(get_late(&mut w, HIGH, 171_000, 1950), 1920 * MS);
    assert_eq!(w.debug_state().window, None);

    assert_eq!(get(&mut w, HIGH, 180_000, 2030), 2020 * MS);
    let before = w.debug_state();
    assert_eq!(get_late(&mut w, HIGH, 177_300, 2050), 1990 * MS);
    // a margin of 5 ms, below the smallest one of the window
    assert_eq!(get_late(&mut w, HIGH, 179_100, 2015), 2010 * MS);
    // over 1 s more arrival than RTP time since the last packet
    assert_eq!(get_late(&mut w, HIGH, 171_000, 3100), 1920 * MS);
    // after the end of the window
    assert_eq!(get_late(&mut w, HIGH, 1_071_000, 12_100), 11_920 * MS);
    // no report
    assert_eq!(get_late(&mut w, LOW, 177_300, 3100), 3100 * MS);
    assert_eq!(w.debug_state(), before);
}

#[test]
fn a_late_packet_passes_by_the_floor() {
    let mut w = three_streams();
    assert_eq!(get(&mut w, HIGH, 90_000, 1080), 1080 * MS);
    assert!(w.on_sender_report(HIGH, &report(96_300, 1070, 1090)));
    assert_eq!(get(&mut w, HIGH, 92_970, 1113), 1080 * MS);
    let before = w.debug_state();
    assert_eq!(get_late(&mut w, HIGH, 91_800, 1120), 1040 * MS);
    assert_eq!(w.debug_state(), before);
}

#[test]
fn a_late_packet_from_the_future_lowers_the_offset_and_nothing_else() {
    let mut w = three_streams();
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1100)));
    assert_eq!(get(&mut w, HIGH, 180_000, 2110), 2100 * MS);
    let before = w.debug_state();
    assert_eq!(get_late(&mut w, HIGH, 179_100, 2030), 2030 * MS);
    assert_eq!(delay(&w), 40 * MS);
    // exactly 1 s
    assert_eq!(get_late(&mut w, HIGH, 270_000, 2040), 2040 * MS);
    assert_eq!(delay(&w), -960 * MS);
    let offset = Some((-960 - AHEAD) * MS);
    assert_eq!(w.debug_state(), WallclockState { offset, ..before });
}

#[test]
fn a_late_packet_beyond_the_limits_gets_arrival_and_changes_nothing() {
    let mut w = three_streams();
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1020)));
    assert_eq!(get(&mut w, HIGH, 180_000, 2060), 2020 * MS);
    let before = w.debug_state();
    // margins of -1,001 ms, 10 s and 10,001 ms
    assert_eq!(get_late(&mut w, HIGH, 270_000, 2019), 2019 * MS);
    assert_eq!(get_late(&mut w, HIGH, 171_000, 11_920), 1920 * MS);
    assert_eq!(get_late(&mut w, HIGH, 171_000, 11_921), 11_921 * MS);
    assert_eq!(w.debug_state(), before);
}

// Rule 8

#[test]
fn rtp_pause_drops_the_anchor() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    assert_eq!(get(&mut w, SOUND, 180_000, 2020), 2020 * MS);
    // 20 ms of RTP time in 1,020 ms: exactly 1 s more
    assert_eq!(get(&mut w, SOUND, 181_800, 3040), 2040 * MS);
    assert_eq!(w.counters().anchors_dropped_by_stall, 0);
    let before = w.debug_state();

    assert_eq!(get(&mut w, SOUND, 183_600, 4061), 4061 * MS);
    assert_eq!(w.counters().anchors_dropped_by_stall, 1);
    assert_eq!(stream(&w, SOUND).anchor, None);
    assert_eq!(stream(&w, SOUND).floor, None);
    assert_eq!(get(&mut w, SOUND, 185_400, 4081), 4081 * MS);
    assert_eq!(w.debug_state().offset, before.offset);
    assert_eq!(w.debug_state().window, before.window);

    // Captured at 4,041. The next result is not before the last one.
    assert!(w.on_sender_report(SOUND, &report(185_400, 4041, 4085)));
    assert_eq!(get(&mut w, SOUND, 186_300, 4091), 4081 * MS);
    assert_eq!(get(&mut w, SOUND, 189_000, 4121), 4101 * MS);
}

// Rule 9

#[test]
fn a_wrong_report_on_one_stream_leaves_the_others() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    // The RTP time is 2 s behind the moment the report names.
    assert!(w.on_sender_report(HIGH, &report(0, 2000, 2020)));
    assert_eq!(get(&mut w, HIGH, 180_000, 2060), 2060 * MS);
    assert_eq!(w.counters().anchors_dropped_by_margin, 1);
    assert_eq!(stream(&w, HIGH).anchor, None);
    assert_eq!(delay(&w), 20 * MS);
    assert_eq!(get(&mut w, SOUND, 180_000, 2070), 2020 * MS);
    // and a right report puts it back, not before its last result
    assert!(w.on_sender_report(HIGH, &report(180_000, 2000, 2080)));
    assert_eq!(get(&mut w, HIGH, 181_800, 2100), 2060 * MS);
    assert_eq!(get(&mut w, HIGH, 189_000, 2160), 2120 * MS);
}

#[test]
fn a_margin_of_minus_1_s_is_still_a_fast_path() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 2100)));
    assert_eq!(get(&mut w, SOUND, 180_000, 2100), 2100 * MS);
    assert_eq!(w.counters().anchors_dropped_by_margin, 0);
    assert_eq!(delay(&w), 100 * MS);
}

// Rule 10

#[test]
fn one_bad_ntp_is_ignored_three_are_a_step() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1060)));
    assert_eq!(get(&mut w, SOUND, 90_000, 1020), 1020 * MS);
    assert_eq!(get(&mut w, HIGH, 90_000, 1060), 1020 * MS);

    let before = w.debug_state();
    assert!(!w.on_sender_report(SOUND, &report(180_000, 62_000, 2020)));
    assert_eq!(w.debug_state().offset, before.offset);
    assert_eq!(w.debug_state().streams, before.streams);
    // A good one, so the count starts again.
    assert!(w.on_sender_report(HIGH, &report(180_000, 2000, 2060)));
    assert!(w.debug_state().refused_samples.is_empty());
    assert!(!w.on_sender_report(SOUND, &report(270_000, 63_000, 3020)));
    assert!(!w.on_sender_report(HIGH, &report(270_000, 63_000, 3060)));
    assert_eq!(delay(&w), 20 * MS);
    assert_eq!(w.counters().offset_steps, 0);

    // The third in a row: the clock is 60 s further ahead, and the fastest of the three counts.
    assert!(w.on_sender_report(HIGH, &report(360_000, 64_000, 4060)));
    assert_eq!(delay(&w), -59_980 * MS);
    let state = w.debug_state();
    assert_eq!(state.window, None);
    assert!(state.refused_samples.is_empty());
    assert_eq!(state.counters.reports_refused, 3);
    assert_eq!(state.counters.offset_steps, 1);
    assert_eq!(stream(&w, SOUND).anchor, None);
    assert_eq!(stream(&w, HIGH).floor, None);
    assert_eq!(get(&mut w, HIGH, 360_000, 4060), 4020 * MS);
    assert_eq!(get(&mut w, SOUND, 360_000, 4070), 4070 * MS);
    // from arrival time to report time without a step back
    assert!(w.on_sender_report(SOUND, &report(360_000, 64_000, 4075)));
    assert_eq!(get(&mut w, SOUND, 360_450, 4080), 4070 * MS);
    assert_eq!(get(&mut w, SOUND, 365_400, 4110), 4080 * MS);
}

#[test]
fn a_step_is_seen_when_the_paths_of_the_streams_differ() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 1150)));
    assert!(!w.on_sender_report(SOUND, &report(180_000, 62_000, 2020)));
    assert!(!w.on_sender_report(HIGH, &report(180_000, 62_000, 2150)));
    assert!(w.on_sender_report(SOUND, &report(270_000, 63_000, 3020)));
    assert_eq!(delay(&w), -59_980 * MS);
    assert!(w.on_sender_report(HIGH, &report(270_000, 63_000, 3150)));
    assert_eq!(get(&mut w, SOUND, 360_000, 4020), 4020 * MS);
    assert_eq!(get(&mut w, HIGH, 360_000, 4150), 4020 * MS);
}

#[test]
fn refused_reports_that_differ_are_no_step() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    // the first, then 1,500, 3,000 and 2,500 ms above it: always over 1 s among the last three
    assert!(!w.on_sender_report(SOUND, &report(180_000, 62_000, 2020)));
    assert!(!w.on_sender_report(SOUND, &report(270_000, 63_000, 4520)));
    assert!(!w.on_sender_report(SOUND, &report(360_000, 64_000, 7020)));
    assert!(!w.on_sender_report(SOUND, &report(450_000, 65_000, 7520)));
    assert_eq!(delay(&w), 20 * MS);
    assert_eq!(w.debug_state().refused_samples.len(), 2);
    // 2,000 ms above: the last three lie within 1 s, and this one is the smallest
    assert!(w.on_sender_report(SOUND, &report(540_000, 66_000, 8020)));
    assert_eq!(delay(&w), -57_980 * MS);
}

#[test]
fn the_limits_of_a_report_are_1_s_below_and_5_s_above() {
    let first = || {
        let mut w = three_streams();
        assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
        w
    };
    let mut w = first();
    assert!(w.on_sender_report(HIGH, &report(90_000, 2000, 1020)));
    assert_eq!(delay(&w), -980 * MS);
    assert!(!first().on_sender_report(HIGH, &report(90_000, 2001, 1020)));
    let mut w = first();
    assert!(w.on_sender_report(HIGH, &report(90_000, 1000, 6020)));
    assert_eq!(delay(&w), 20 * MS);
    assert!(!first().on_sender_report(HIGH, &report(90_000, 1000, 6021)));
}

#[test]
fn a_report_without_an_ntp_time_is_refused() {
    let mut w = three_streams();
    let empty = SenderReport {
        ntp_timestamp: 0,
        ..report(90_000, 1000, 1020)
    };
    assert!(!w.on_sender_report(SOUND, &empty));
    assert_eq!(w.debug_state().offset, None);
    assert_eq!(w.counters().reports_refused, 1);
}

#[test]
fn a_report_without_an_ntp_time_neither_counts_for_a_step_nor_against_it() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    assert!(!w.on_sender_report(SOUND, &report(180_000, 62_000, 2020)));
    assert!(!w.on_sender_report(SOUND, &report(270_000, 63_000, 3020)));
    let empty = SenderReport {
        ntp_timestamp: 0,
        ..report(270_000, 63_000, 3030)
    };
    assert!(!w.on_sender_report(HIGH, &empty));
    assert_eq!(w.counters().offset_steps, 0);
    assert!(w.on_sender_report(SOUND, &report(360_000, 64_000, 4020)));
    assert_eq!(w.counters().offset_steps, 1);
}

// Rule 11

#[test]
fn new_ssrc_keeps_the_offset() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    w.remove_stream(HIGH);
    w.add_stream(4, 90_000);
    assert!(w.on_sender_report(4, &report(7, 1000, 1060)));
    assert_eq!(delay(&w), 20 * MS);
    assert_eq!(get(&mut w, 4, 90_007, 2060), 2020 * MS);
    assert_eq!(get(&mut w, HIGH, 180_000, 2060), 2060 * MS);
    assert_eq!(w.counters().packets_of_unknown_ssrc, 1);
}

#[test]
fn a_stream_added_again_starts_without_a_report() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    assert_eq!(get(&mut w, SOUND, 180_000, 2030), 2020 * MS);
    w.add_stream(SOUND, 48_000);
    assert_eq!(delay(&w), 20 * MS);
    assert_eq!(get(&mut w, SOUND, 5, 2050), 2050 * MS);
    assert!(w.on_sender_report(SOUND, &report(5, 2030, 2060)));
    assert_eq!(get(&mut w, SOUND, 48_005, 3060), 3050 * MS);
}

#[test]
fn unknown_ssrc_gets_arrival_and_is_counted() {
    let mut w = three_streams();
    assert!(w.on_sender_report(SOUND, &report(90_000, 1000, 1020)));
    let before = w.debug_state();
    assert_eq!(get(&mut w, UNKNOWN, 180_000, 2060), 2060 * MS);
    assert!(!w.on_sender_report(UNKNOWN, &report(180_000, 2000, 2010)));
    let counters = Counters {
        packets_of_unknown_ssrc: 1,
        reports_refused: 1,
        ..Counters::default()
    };
    assert_eq!(w.debug_state(), WallclockState { counters, ..before });
}

#[test]
fn a_clock_rate_of_0_is_refused() {
    let mut w = PublisherWallclock::new();
    w.add_stream(SOUND, 0);
    assert!(w.debug_state().streams.is_empty());
    assert_eq!(w.counters().clock_rates_refused, 1);
}

// Rule 12

#[test]
fn seven_hours_without_a_report_keep_results_near_the_arrival() {
    let mut w = three_streams();
    assert!(w.on_sender_report(HIGH, &report(0, 0, 60)));
    for second in 1..=7 * 60 * 60_i64 {
        let arrival = second * 1000 + 60;
        let result = get(&mut w, HIGH, second as u64 * 90_000, arrival);
        assert!(result <= arrival * MS, "second {second}");
        assert!(result >= (arrival - 10_000) * MS, "second {second}");
    }
    // 2^31 ticks are 6.6 hours, from there on a tick difference reads as negative
    assert_eq!(w.counters().anchors_dropped_by_age, 1);
    assert_eq!(delay(&w), 60 * MS);
}

#[test]
fn a_margin_above_10_s_drops_the_anchor() {
    let mut w = three_streams();
    for ssrc in [SOUND, HIGH, LOW] {
        assert!(w.on_sender_report(ssrc, &report(0, 0, 20)));
    }
    assert_eq!(get(&mut w, HIGH, 90_000, 10_020), 1020 * MS);
    assert_eq!(get(&mut w, LOW, 90_000, 11_020), 1020 * MS);
    let before = w.debug_state();
    assert_eq!(before.counters, Counters::default());

    assert_eq!(get(&mut w, SOUND, 90_000, 11_021), 11_021 * MS);
    assert_eq!(w.counters().anchors_dropped_by_age, 1);
    assert_eq!(stream(&w, SOUND).anchor, None);
    assert_eq!(w.debug_state().offset, before.offset);
    assert_eq!(w.debug_state().window, before.window);
    assert!(w.on_sender_report(SOUND, &report(990_000, 11_000, 11_030)));
    assert_eq!(stream(&w, SOUND).floor, Some(11_021 * MS));
}

// Numbers at their limits

#[test]
fn rtp_wrap_between_report_and_packet() {
    let mut w = three_streams();
    assert!(w.on_sender_report(HIGH, &report(u32::MAX - 44_999, 1000, 1020)));
    // half a second to the wrap and half a second on, from another counter of wraps
    assert_eq!(get(&mut w, HIGH, (7 << 32) + 45_000, 2020), 2020 * MS);
    // and a packet before a report after the wrap
    assert!(w.on_sender_report(HIGH, &report(90_000, 2500, 2520)));
    assert_eq!(get_late(&mut w, HIGH, (7 << 32) - 45_000, 2530), 1020 * MS);
}

#[test]
fn times_at_the_limits_give_the_arrival() {
    let times = [i64::MIN, i64::MAX];
    let last_ntp = SenderReport {
        rtp_timestamp: 5,
        ntp_timestamp: u64::MAX,
        ..SenderReport::default()
    };
    // the oldest server time less 136 years does not fit
    let mut w = three_streams();
    let at = i64::MIN;
    assert!(!w.on_sender_report(SOUND, &SenderReport { at, ..last_ntp }));
    assert_eq!(w.debug_state().offset, None);

    for ntp_timestamp in [1, u64::MAX] {
        for at in times {
            for arrivals in [[times[0], times[1]], [times[1], times[0]], [0, 0]] {
                let mut w = PublisherWallclock::new();
                // one tick a second, the largest step in time
                w.add_stream(SOUND, 1);
                w.add_stream(HIGH, 1);
                for arrival in arrivals {
                    for ssrc in [SOUND, HIGH] {
                        let report = SenderReport {
                            ntp_timestamp,
                            at,
                            ..last_ntp
                        };
                        w.on_sender_report(ssrc, &report);
                        let same = w.wallclock_for(&packet_nanos(ssrc, 5, arrival));
                        if arrival != 0 {
                            assert_eq!(same, arrival, "{ntp_timestamp} {at}");
                        }
                        for ext_timestamp in [0, 0x7fff_ffff, 0x8000_0005, u64::MAX] {
                            let result =
                                w.wallclock_for(&packet_nanos(ssrc, ext_timestamp, arrival));
                            assert!(result <= arrival, "{ntp_timestamp} {at} {ext_timestamp}");
                        }
                    }
                }
            }
        }
    }
}
