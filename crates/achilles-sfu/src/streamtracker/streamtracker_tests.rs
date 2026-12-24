//! What LiveKit's test does not cover. Each value follows from reading the Go code.
#![allow(
    clippy::unwrap_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "tests"
)]

use super::{
    Counters, StreamStatus, StreamTracker, StreamTrackerParams, TrackerCall, TrackerEvent,
};
use crate::packet::MonoNanos;
use crate::streamtracker::{
    StreamStatusChange, StreamTrackerPacket, StreamTrackerPacketConfig,
    default_stream_tracker_packet_config_screenshare, default_stream_tracker_packet_config_video,
};

const MS: i64 = 1_000_000;
const CYCLE: i64 = 500 * MS;
const SECOND: i64 = 1_000 * MS;

fn tracker(samples_required: u32, cycles_required: u32, report_interval: i64) -> StreamTracker {
    StreamTracker::new(StreamTrackerParams {
        stream_tracker_impl: StreamTrackerPacket::new(StreamTrackerPacketConfig {
            samples_required,
            cycles_required,
            cycle_duration: CYCLE,
        }),
        bitrate_report_interval: report_interval,
    })
}

fn packet(tracker: &mut StreamTracker, now: MonoNanos, temporal: i32, size: usize) {
    tracker.observe(now, temporal, size, 1, false, 0);
}

fn status(at: MonoNanos, status: StreamStatus) -> TrackerEvent {
    TrackerEvent {
        at,
        call: TrackerCall::StatusChanged(status),
    }
}

fn available(at: MonoNanos) -> TrackerEvent {
    TrackerEvent {
        at,
        call: TrackerCall::BitrateAvailable,
    }
}

#[test]
fn the_names_are_those_of_livekit() {
    // streamtracker.go:33-40, interfaces.go:27-34
    assert_eq!(StreamStatus::Stopped.to_string(), "stopped");
    assert_eq!(StreamStatus::Active.to_string(), "active");
    assert_eq!(StreamStatusChange::None.to_string(), "none");
    assert_eq!(StreamStatusChange::Stopped.to_string(), "stopped");
    assert_eq!(StreamStatusChange::Active.to_string(), "active");
}

#[test]
fn the_default_configs_are_those_of_livekit() {
    // streamtracker_packet.go:32-64
    let video = default_stream_tracker_packet_config_video();
    let of = |layer: i32| {
        let c = video[&layer];
        (c.samples_required, c.cycles_required, c.cycle_duration)
    };
    assert_eq!(video.len(), 3);
    assert_eq!(of(0), (1, 4, CYCLE));
    assert_eq!(of(1), (5, 20, CYCLE));
    assert_eq!(of(2), (5, 20, CYCLE));

    let share = default_stream_tracker_packet_config_screenshare();
    assert_eq!(share.len(), 3);
    for c in share.values() {
        assert_eq!(
            (c.samples_required, c.cycles_required, c.cycle_duration),
            (1, 1, 2 * SECOND)
        );
    }
}

#[test]
fn a_tick_counts_only_when_its_time_has_come() {
    let mut t = tracker(2, 3, 10 * SECOND);
    assert_eq!(t.next_wake_up(), None);

    packet(&mut t, 0, 0, 100);
    assert_eq!(t.next_wake_up(), Some(CYCLE));
    assert_eq!(t.process(CYCLE - 1), [status(0, StreamStatus::Active)]);

    // one packet of two wanted
    assert_eq!(t.process(CYCLE), [status(CYCLE, StreamStatus::Stopped)]);
    assert_eq!(t.status(), StreamStatus::Stopped);
    // the ticker goes on while the layer is stopped
    assert_eq!(t.next_wake_up(), Some(2 * CYCLE));
}

#[test]
fn a_layer_comes_back_after_enough_cycles_in_a_row() {
    let mut t = tracker(2, 3, 10 * SECOND);
    packet(&mut t, 0, 0, 100);
    assert_eq!(t.process(CYCLE).len(), 2);

    // two good cycles, one with a single packet, then three good ones
    for cycle in [1, 2, 4, 5] {
        packet(&mut t, cycle * CYCLE + 1, 0, 100);
        packet(&mut t, cycle * CYCLE + 2, 0, 100);
    }
    packet(&mut t, 3 * CYCLE + 1, 0, 100);
    assert_eq!(t.process(6 * CYCLE), []);
    assert_eq!(t.debug_state().stream_tracker_impl.cycle_count, 2);

    packet(&mut t, 6 * CYCLE + 1, 0, 100);
    packet(&mut t, 6 * CYCLE + 2, 0, 100);
    assert_eq!(t.process(7 * CYCLE - 1), []);
    assert_eq!(
        t.process(7 * CYCLE),
        [status(7 * CYCLE, StreamStatus::Active)]
    );
}

#[test]
fn packets_that_come_later_than_a_tick_are_counted_after_it() {
    let mut t = tracker(1, 1, 10 * SECOND);
    packet(&mut t, 0, 0, 100);
    // the tick at CYCLE is done first, so this packet belongs to the second cycle
    packet(&mut t, CYCLE, 0, 100);
    let state = t.debug_state();
    assert_eq!(state.stream_tracker_impl.count_since_last, 1);
    assert_eq!(state.stream_tracker_impl.cycle_count, 1);
    assert_eq!(t.process(2 * CYCLE), [status(0, StreamStatus::Active)]);
}

#[test]
fn a_call_from_outside_does_the_ticks_that_are_due_first() {
    let mut t = tracker(5, 60, 10 * SECOND);
    packet(&mut t, 0, 0, 100);
    t.reset(3 * CYCLE);
    // stopped by the tick at CYCLE, so the reset itself changes nothing
    assert_eq!(
        t.process(3 * CYCLE),
        [
            status(0, StreamStatus::Active),
            status(CYCLE, StreamStatus::Stopped)
        ]
    );
    assert_eq!(t.next_wake_up(), None);
}

#[test]
fn pause_stops_the_tickers_and_keeps_the_bitrate() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, 0, 1_000);
    // half a second of nothing stops the layer, the report at one second still comes
    let events = t.process(SECOND);
    assert_eq!(events.last(), Some(&available(SECOND)));
    assert_eq!(t.bitrate_temporal_cumulative(), [8_000, 0, 0, 0]);

    t.set_paused(true, SECOND);
    assert_eq!(t.next_wake_up(), None);
    assert_eq!(t.process(10 * SECOND), []);
    assert_eq!(t.bitrate_temporal_cumulative(), [8_000, 0, 0, 0]);
    assert_eq!(t.debug_state().generation, 1);

    t.set_paused(false, 10 * SECOND);
    assert_eq!(t.bitrate_temporal_cumulative(), [0; 4]);
    assert_eq!(t.debug_state().generation, 2);
    assert!(!t.debug_state().stream_tracker_impl.initialized);
}

#[test]
fn pausing_an_active_layer_stops_it() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, 0, 1_000);
    t.set_paused(true, 1);
    assert_eq!(
        t.process(1),
        [
            status(0, StreamStatus::Active),
            status(1, StreamStatus::Stopped)
        ]
    );
    // pausing twice does nothing
    t.set_paused(true, 2);
    assert_eq!(t.process(2), []);
    assert_eq!(t.debug_state().generation, 1);
}

#[test]
fn reset_clears_counts_and_bytes_and_restarts_the_tickers() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, 0, 1_000);
    let _ = t.process(SECOND);
    packet(&mut t, SECOND + 1, 1, 500);
    t.reset(SECOND + 2);
    let state = t.debug_state();
    assert_eq!(state.bytes_for_bitrate, [0; 4]);
    assert_eq!(state.bitrate, [0; 4]);
    assert_eq!(state.last_bitrate_report, Some(SECOND));
    assert_eq!(t.next_wake_up(), None);

    packet(&mut t, 2 * SECOND + 7, 0, 1_000);
    assert_eq!(t.next_wake_up(), Some(2 * SECOND + 7 + CYCLE));
    assert_eq!(t.debug_state().last_bitrate_report, Some(2 * SECOND + 7));
}

#[test]
fn a_stopped_tracker_ignores_packets_and_reset() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, 0, 1_000);
    let _ = t.process(0);
    t.stop(1);
    t.stop(2);
    packet(&mut t, 3, 0, 1_000);
    t.reset(4);
    assert_eq!(t.process(10 * SECOND), []);
    let state = t.debug_state();
    assert!(state.is_stopped);
    assert_eq!(state.generation, 1);
    // stop tells nobody and changes no status
    assert_eq!(state.status, StreamStatus::Active);
    assert_eq!(state.bytes_for_bitrate, [1_000, 0, 0, 0]);
}

#[test]
fn a_packet_without_payload_is_not_seen() {
    let mut t = tracker(1, 1, SECOND);
    t.observe(0, 0, 1_000, 0, true, 0);
    assert_eq!(t.process(0), []);
    assert!(!t.debug_state().stream_tracker_impl.initialized);
}

#[test]
fn a_temporal_layer_out_of_range_still_counts_as_a_packet() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, -1, 1_000);
    assert_eq!(t.status(), StreamStatus::Active);
    assert_eq!(t.counters(), Counters::default());
    packet(&mut t, 1, 4, 1_000);
    packet(&mut t, 2, i32::MAX, 1_000);
    assert_eq!(t.counters().invalid_temporal_layer, 2);
    assert_eq!(t.debug_state().bytes_for_bitrate, [0; 4]);
    assert_eq!(t.debug_state().stream_tracker_impl.count_since_last, 3);
}

#[test]
fn bitrate_is_bits_over_the_time_since_the_last_report() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, 0, 1_000);
    let events = t.process(SECOND);
    assert_eq!(events.last(), Some(&available(SECOND)));
    assert_eq!(t.debug_state().bitrate, [8_000, 0, 0, 0]);
    assert_eq!(t.debug_state().bytes_for_bitrate, [0; 4]);

    // still something: no call
    packet(&mut t, SECOND + 1, 0, 1);
    let events = t.process(2 * SECOND);
    assert!(!events.contains(&available(2 * SECOND)));
    assert_eq!(t.debug_state().bitrate, [8, 0, 0, 0]);

    // nothing at all: the layer's bitrate goes away, which is a change
    let events = t.process(3 * SECOND);
    assert_eq!(events, [available(3 * SECOND)]);
    assert_eq!(t.debug_state().bitrate, [0; 4]);

    // nothing again: no change
    assert_eq!(t.process(4 * SECOND), []);
}

#[test]
fn a_report_over_more_than_a_second_divides_by_it() {
    let mut t = tracker(1, 1, 4 * SECOND);
    packet(&mut t, 0, 2, 1_001);
    let _ = t.process(4 * SECOND);
    assert_eq!(t.debug_state().bitrate, [0, 0, 2_002, 0]);
}

#[test]
fn very_large_counts_wrap_as_in_go() {
    let mut t = tracker(1, 1, SECOND);
    // 2^59 bytes are 2^62 bits
    packet(&mut t, 0, 0, 1 << 59);
    // 2^60 bytes are 2^63 bits, which wraps to the lowest number
    packet(&mut t, 0, 1, 1 << 60);
    // 2^61 bytes are 2^64 bits, which wraps to 0
    packet(&mut t, 0, 2, 1 << 61);
    let events = t.process(SECOND);
    assert_eq!(
        t.debug_state().bitrate,
        [4_611_686_018_427_387_904, i64::MIN, 0, 0]
    );
    assert_eq!(events.last(), Some(&available(SECOND)));
}

#[test]
fn a_negative_bitrate_that_goes_to_0_is_no_change() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 0, 1, 1 << 60);
    // below 0 is neither above 0 nor the other way round
    assert!(!t.process(SECOND).contains(&available(SECOND)));
    assert!(!t.process(2 * SECOND).contains(&available(2 * SECOND)));
}

#[test]
fn both_ticks_at_one_instant_check_the_status_first() {
    let mut t = StreamTracker::new(StreamTrackerParams {
        stream_tracker_impl: StreamTrackerPacket::new(StreamTrackerPacketConfig {
            samples_required: 2,
            cycles_required: 1,
            cycle_duration: SECOND,
        }),
        bitrate_report_interval: SECOND,
    });
    packet(&mut t, 0, 0, 1_000);
    assert_eq!(
        t.process(SECOND),
        [
            status(0, StreamStatus::Active),
            status(SECOND, StreamStatus::Stopped),
            available(SECOND)
        ]
    );
}

#[test]
fn a_report_interval_of_0_never_ticks() {
    for interval in [0, -SECOND, i64::MIN] {
        let mut t = tracker(1, 1, interval);
        packet(&mut t, 0, 0, 1_000);
        assert_eq!(t.next_wake_up(), Some(CYCLE));
        let _ = t.process(10 * SECOND);
        assert_eq!(t.debug_state().bytes_for_bitrate, [1_000, 0, 0, 0]);
        assert_eq!(t.debug_state().bitrate, [0; 4]);
    }
}

#[test]
fn a_report_with_no_time_since_the_last_is_skipped() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, 5, 0, 1_000);
    let _ = t.process(5);
    t.bitrate_report(5);
    t.bitrate_report(4);
    assert_eq!(t.process(5), []);
    assert_eq!(t.debug_state().bytes_for_bitrate, [1_000, 0, 0, 0]);
    assert_eq!(t.debug_state().last_bitrate_report, Some(5));
}

#[test]
fn the_bitrates_add_up_to_the_first_gap() {
    // streamtracker.go:236-256
    for (bitrate, cumulative) in [
        ([1, 2, 3, 4], [1, 3, 6, 10]),
        ([1, 2, 0, 0], [1, 3, 0, 0]),
        ([1, 0, 3, 4], [1, 0, 0, 0]),
        ([0, 2, 3, 4], [0, 0, 0, 0]),
        ([1, 2, 0, 4], [1, 3, 0, 0]),
        ([0, 0, 0, 0], [0, 0, 0, 0]),
        ([i64::MAX, 1, 0, 0], [i64::MAX, i64::MIN, 0, 0]),
        // a sum of 0 is a gap too
        ([-1, 1, 5, 0], [-1, 0, 0, 0]),
    ] {
        let mut t = tracker(1, 1, SECOND);
        t.bitrate = bitrate;
        assert_eq!(t.bitrate_temporal_cumulative(), cumulative, "{bitrate:?}");
    }
}

#[test]
fn a_tick_past_the_last_time_never_comes() {
    let mut t = tracker(1, 1, SECOND);
    packet(&mut t, i64::MAX - 1, 0, 1_000);
    assert_eq!(t.next_wake_up(), None);
    assert_eq!(
        t.process(i64::MAX),
        [status(i64::MAX - 1, StreamStatus::Active)]
    );
}
