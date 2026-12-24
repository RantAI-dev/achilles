//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{
    DEFAULT_NACK_TRACKER_CONFIG_NON_PROBE as NON_PROBE, DEFAULT_NACK_TRACKER_CONFIG_PROBE as PROBE,
    NackTracker, NackTrackerConfig,
};

fn counts(tracker: &NackTracker) -> (Option<i64>, u32, u32) {
    let state = tracker.debug_state();
    (state.window_start_time, state.packets, state.repeated_nacks)
}

#[test]
fn the_window_starts_with_the_first_repeated_nack() {
    let mut tracker = NackTracker::new(NON_PROBE);
    tracker.add(100, 0, 5);
    assert_eq!(counts(&tracker), (None, 0, 0));
    assert_eq!(tracker.get_ratio(), 0.0);
    tracker.add(10, 1, 6);
    tracker.add(10, 1, 7);
    assert_eq!(counts(&tracker), (Some(6), 20, 2));
    assert_eq!(tracker.debug_state().config, NON_PROBE);
}

#[test]
fn the_ratio_at_its_threshold_does_not_trigger() {
    let later = NON_PROBE.window_min_duration + 1;
    for (repeated_nacks, triggered) in [(8, false), (9, true)] {
        let mut tracker = NackTracker::new(NON_PROBE);
        tracker.add(100, repeated_nacks, 0);
        assert_eq!(tracker.is_triggered(later), triggered);
    }
    let later = PROBE.window_min_duration + 1;
    for (repeated_nacks, triggered) in [(4, false), (5, true)] {
        let mut tracker = NackTracker::new(PROBE);
        tracker.add(100, repeated_nacks, 0);
        assert_eq!(tracker.is_triggered(later), triggered);
    }
}

#[test]
fn the_window_must_be_older_than_the_minimum() {
    let mut tracker = NackTracker::new(NON_PROBE);
    tracker.add(10, 10, 50);
    assert!(!tracker.is_triggered(50));
    assert!(!tracker.is_triggered(50 + NON_PROBE.window_min_duration));
    assert!(tracker.is_triggered(51 + NON_PROBE.window_min_duration));
}

#[test]
fn a_window_older_than_the_maximum_is_dropped_by_the_next_add() {
    let end = NON_PROBE.window_max_duration;
    let mut tracker = NackTracker::new(NON_PROBE);
    tracker.add(10, 10, 0);
    tracker.add(10, 0, end);
    assert_eq!(counts(&tracker), (Some(0), 20, 10));
    // only an add drops it
    assert!(tracker.is_triggered(end + 1));
    let mut restarted = tracker.clone();
    tracker.add(10, 0, end + 1);
    assert_eq!(counts(&tracker), (None, 0, 0));
    restarted.add(10, 2, end + 1);
    assert_eq!(counts(&restarted), (Some(end + 1), 10, 2));
}

#[test]
fn a_duration_of_zero_switches_a_limit_off() {
    let mut tracker = NackTracker::new(NackTrackerConfig {
        window_min_duration: 0,
        window_max_duration: 0,
        ratio_threshold: 0.0,
    });
    tracker.add(1, 1, i64::MIN);
    tracker.add(1, 1, i64::MAX);
    assert_eq!(counts(&tracker), (Some(i64::MIN), 2, 2));
    assert!(!tracker.is_triggered(i64::MAX));
}

#[test]
fn the_ratio_stays_between_zero_and_one() {
    let mut tracker = NackTracker::new(NON_PROBE);
    tracker.add(0, 3, 0);
    assert_eq!(tracker.get_ratio(), 0.0);
    tracker.add(2, 0, 0);
    assert_eq!(tracker.get_ratio(), 1.0);
    tracker.add(4, 0, 0);
    assert_eq!(tracker.get_ratio(), 0.5);
}

#[test]
fn the_counters_wrap_as_in_go() {
    let mut tracker = NackTracker::new(NON_PROBE);
    tracker.add(u32::MAX, u32::MAX, 1);
    tracker.add(3, 1, 2);
    assert_eq!(counts(&tracker), (Some(1), 2, 0));
    // the count is 0 again, so the window starts anew and keeps its packets
    tracker.add(1, 1, 3);
    assert_eq!(counts(&tracker), (Some(3), 3, 1));
}
