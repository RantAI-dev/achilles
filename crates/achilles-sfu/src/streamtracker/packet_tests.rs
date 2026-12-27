//! `pkg/sfu/streamtracker/streamtracker_packet_test.go` at `8a74bad9`, one test per subtest of
//! `TestStreamTracker`. Where Go waits for its goroutine, the calls are taken with the time passed.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::{StreamStatus, StreamTracker, StreamTrackerParams, TrackerCall, TrackerEvent};
use crate::packet::MonoNanos;
use crate::streamtracker::{StreamTrackerPacket, StreamTrackerPacketConfig};

const SECOND: i64 = 1_000_000_000;

// streamtracker_packet_test.go:28-44, newStreamTrackerPacket
fn new_stream_tracker_packet(samples_required: u32, cycles_required: u32) -> StreamTracker {
    let stp = StreamTrackerPacket::new(StreamTrackerPacketConfig {
        samples_required,
        cycles_required,
        cycle_duration: SECOND / 2,
    });

    StreamTracker::new(StreamTrackerParams {
        stream_tracker_impl: stp,
        bitrate_report_interval: SECOND,
    })
}

fn observe(tracker: &mut StreamTracker, now: MonoNanos) {
    tracker.observe(now, 0, 20, 10, false, 0);
}

/// The calls to `onStatusChanged`.
fn status_calls(tracker: &mut StreamTracker, now: MonoNanos) -> Vec<StreamStatus> {
    tracker
        .process(now)
        .into_iter()
        .filter_map(|event: TrackerEvent| match event.call {
            TrackerCall::StatusChanged(status) => Some(status),
            TrackerCall::BitrateAvailable => None,
        })
        .collect()
}

// TestStreamTracker/flips to active on first observe
#[test]
fn flips_to_active_on_first_observe() {
    let mut tracker = new_stream_tracker_packet(5, 60);
    tracker.start();
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    // observe first packet
    observe(&mut tracker, 0);

    assert_eq!(status_calls(&mut tracker, 0), [StreamStatus::Active]);
    assert_eq!(tracker.status(), StreamStatus::Active);

    tracker.stop(0);
}

// TestStreamTracker/flips to inactive immediately
#[test]
fn flips_to_inactive_immediately() {
    let mut tracker = new_stream_tracker_packet(5, 60);
    tracker.start();
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    observe(&mut tracker, 0);
    assert_eq!(status_calls(&mut tracker, 0), [StreamStatus::Active]);
    assert_eq!(tracker.status(), StreamStatus::Active);

    // run a single iteration
    tracker.update_status(0);

    assert_eq!(status_calls(&mut tracker, 0), [StreamStatus::Stopped]);
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    tracker.stop(0);
}

// TestStreamTracker/flips back to active after iterations
#[test]
fn flips_back_to_active_after_iterations() {
    let mut tracker = new_stream_tracker_packet(1, 2);
    tracker.start();
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    observe(&mut tracker, 0);
    assert_eq!(tracker.status(), StreamStatus::Active);

    tracker.set_status_locked(StreamStatus::Stopped);

    observe(&mut tracker, 0);
    tracker.update_status(0);
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    observe(&mut tracker, 0);
    tracker.update_status(0);
    assert_eq!(tracker.status(), StreamStatus::Active);

    tracker.stop(0);
}

// TestStreamTracker/changes to inactive when paused
#[test]
fn changes_to_inactive_when_paused() {
    let mut tracker = new_stream_tracker_packet(5, 60);
    tracker.start();
    observe(&mut tracker, 0);
    assert_eq!(tracker.status(), StreamStatus::Active);

    tracker.set_paused(true, 0);
    tracker.update_status(0);
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    tracker.stop(0);
}

// TestStreamTracker/stays active when unpaused while not paused
#[test]
fn stays_active_when_unpaused_while_not_paused() {
    let mut tracker = new_stream_tracker_packet(5, 60);
    tracker.start();
    observe(&mut tracker, 0);
    assert_eq!(tracker.status(), StreamStatus::Active);
    assert_eq!(status_calls(&mut tracker, 0).len(), 1);

    tracker.set_paused(false, 0);
    assert_eq!(
        tracker.status(),
        StreamStatus::Active,
        "unpausing a tracker that is not paused must not reset it"
    );
    assert_eq!(status_calls(&mut tracker, 0), []);

    tracker.stop(0);
}

// TestStreamTracker/resets when unpaused after pause
#[test]
fn resets_when_unpaused_after_pause() {
    let mut tracker = new_stream_tracker_packet(5, 60);
    tracker.start();
    tracker.set_paused(true, 0);
    observe(&mut tracker, 0);
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    tracker.set_paused(false, 0);
    observe(&mut tracker, 0);
    assert_eq!(tracker.status(), StreamStatus::Active);

    tracker.stop(0);
}

// TestStreamTracker/flips back to active on first observe after reset
#[test]
fn flips_back_to_active_on_first_observe_after_reset() {
    let mut tracker = new_stream_tracker_packet(5, 60);
    tracker.start();
    assert_eq!(tracker.status(), StreamStatus::Stopped);

    // observe first packet
    observe(&mut tracker, 0);

    assert_eq!(status_calls(&mut tracker, 0), [StreamStatus::Active]);
    assert_eq!(tracker.status(), StreamStatus::Active);

    // observe a few more
    observe(&mut tracker, 0);
    observe(&mut tracker, 0);
    observe(&mut tracker, 0);
    observe(&mut tracker, 0);
    tracker.update_status(0);

    // should still be active
    assert_eq!(tracker.status(), StreamStatus::Active);
    assert_eq!(status_calls(&mut tracker, 0), []);

    // Reset. The first packet after reset should flip state again
    tracker.reset(0);
    assert_eq!(tracker.status(), StreamStatus::Stopped);
    assert_eq!(status_calls(&mut tracker, 0), [StreamStatus::Stopped]);

    // first packet after reset
    observe(&mut tracker, 0);

    assert_eq!(status_calls(&mut tracker, 0), [StreamStatus::Active]);
    assert_eq!(tracker.status(), StreamStatus::Active);

    tracker.stop(0);
}
