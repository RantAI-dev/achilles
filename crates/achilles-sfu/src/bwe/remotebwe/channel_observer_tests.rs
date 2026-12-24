//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{
    ChannelCongestionReason, ChannelObserver, ChannelTrend,
    DEFAULT_CHANNEL_OBSERVER_CONFIG_PROBE as PROBE,
};

/// Three values are a trend with the config of a probe. The time is past the least NACK window.
const LATER: i64 = PROBE.nack.window_min_duration + 1;

fn observer(estimates: [i64; 3], repeated_nacks: u32) -> ChannelObserver {
    let mut observer = ChannelObserver::new(PROBE, 0);
    observer.add_nack(100, repeated_nacks, 0);
    for estimate in estimates {
        observer.add_estimate(estimate, 0);
    }
    observer
}

#[test]
fn a_falling_estimate_comes_before_losses() {
    assert_eq!(
        observer([3, 2, 1], 50).get_trend(LATER),
        (ChannelTrend::Congesting, ChannelCongestionReason::Estimate)
    );
}

#[test]
fn losses_come_before_a_rising_estimate() {
    let rising = observer([1, 2, 3], 50);
    assert_eq!(
        rising.get_trend(LATER),
        (ChannelTrend::Congesting, ChannelCongestionReason::Loss)
    );
    // one tick earlier the losses do not count yet
    assert_eq!(
        rising.get_trend(LATER - 1),
        (ChannelTrend::Clearing, ChannelCongestionReason::None)
    );
}

#[test]
fn a_level_estimate_without_losses_says_nothing() {
    assert_eq!(
        observer([2, 2, 2], 0).get_trend(LATER),
        (ChannelTrend::Inconclusive, ChannelCongestionReason::None)
    );
}

#[test]
fn it_passes_on_what_its_parts_know() {
    let mut observer = observer([4, 9, 5], 25);
    assert_eq!(observer.get_lowest_estimate(), 4);
    assert_eq!(observer.get_highest_estimate(), 9);
    assert!(observer.has_enough_estimate_samples());
    assert_eq!(observer.get_nack_ratio(), 0.25);

    // a seed comes too late once there are samples
    let before = observer.debug_state();
    observer.seed_estimate(1, 0);
    assert_eq!(observer.debug_state(), before);
    assert_eq!(before.config, PROBE);
    assert_eq!(before.estimate_trend.config, PROBE.estimate);
    assert_eq!(before.nack_tracker.config, PROBE.nack);
}
