//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{TrendDetector, TrendDetectorConfig, TrendDetectorSample, TrendDirection};

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;

/// The two configs LiveKit uses, `channel_observer.go:81-88` and `:95-102`.
const PROBE: TrendDetectorConfig = TrendDetectorConfig {
    required_samples: 3,
    required_samples_min: 3,
    downward_trend_threshold: 0.0,
    downward_trend_max_wait: 5 * SECOND,
    collapse_threshold: 0,
    validity_window: 10 * SECOND,
};
const NON_PROBE: TrendDetectorConfig = TrendDetectorConfig {
    required_samples: 12,
    required_samples_min: 8,
    downward_trend_threshold: -0.6,
    downward_trend_max_wait: 5 * SECOND,
    collapse_threshold: 500 * MS,
    validity_window: 10 * SECOND,
};

fn fed(config: TrendDetectorConfig, samples: &[(i64, i64)]) -> TrendDetector<i64> {
    let mut detector = TrendDetector::new(config, 0);
    for (value, at) in samples {
        detector.add_value(*value, *at);
    }
    detector
}

fn sample(value: i64, at: i64) -> TrendDetectorSample<i64> {
    TrendDetectorSample { value, at }
}

#[test]
fn a_new_detector_knows_nothing() {
    let detector = TrendDetector::<i64>::new(NON_PROBE, 7);
    let state = detector.debug_state();
    assert_eq!((state.start_time, state.num_samples), (7, 0));
    assert_eq!(state.config, NON_PROBE);
    assert_eq!((detector.get_lowest(), detector.get_highest()), (0, 0));
    assert_eq!(detector.get_direction(), TrendDirection::Inconclusive);
    assert!(!detector.has_enough_samples());
    assert_eq!(detector.kendalls_tau(), 0.0);
}

#[test]
fn a_fall_needs_the_minimum_of_samples() {
    // one per second, so the 7th is already past the wait of 5 s
    let falling: Vec<(i64, i64)> = (0..8).map(|i| (1_000 - i, i * SECOND)).collect();
    let seven = fed(NON_PROBE, falling.get(..7).unwrap_or_default());
    assert_eq!(seven.kendalls_tau(), -1.0);
    assert_eq!(seven.get_direction(), TrendDirection::Inconclusive);
    let eight = fed(NON_PROBE, &falling);
    assert_eq!(eight.get_direction(), TrendDirection::Downward);
    assert!(!eight.has_enough_samples());
}

#[test]
fn a_rise_needs_all_required_samples() {
    let mut detector = TrendDetector::new(NON_PROBE, 0);
    for i in 0..11 {
        detector.add_value(1_000 + i, i * 600 * MS);
        assert_eq!(detector.get_direction(), TrendDirection::Inconclusive);
    }
    assert!(!detector.has_enough_samples());
    detector.add_value(1_011, 11 * 600 * MS);
    assert_eq!(detector.get_direction(), TrendDirection::Upward);
    assert!(detector.has_enough_samples());
}

#[test]
fn a_fall_with_fewer_than_required_samples_waits_longer_than_the_maximum() {
    let mut samples: Vec<(i64, i64)> = (0..7).map(|i| (1_000 - i, i * 700 * MS)).collect();
    samples.push((900, 5 * SECOND));
    let at_limit = fed(NON_PROBE, &samples);
    assert_eq!(at_limit.get_direction(), TrendDirection::Inconclusive);
    samples.pop();
    samples.push((900, 5 * SECOND + 1));
    let past_limit = fed(NON_PROBE, &samples);
    assert_eq!(past_limit.get_direction(), TrendDirection::Downward);
}

#[test]
fn the_threshold_itself_is_no_fall() {
    let falling = [(3, 0), (2, 1), (1, 2)];
    let at = TrendDetectorConfig {
        downward_trend_threshold: -1.0,
        ..PROBE
    };
    assert_eq!(fed(at, &falling).kendalls_tau(), -1.0);
    assert_eq!(
        fed(at, &falling).get_direction(),
        TrendDirection::Inconclusive
    );
    assert_eq!(
        fed(PROBE, &falling).get_direction(),
        TrendDirection::Downward
    );

    // one pair up, one down, one equal
    let level = fed(PROBE, &[(1, 0), (2, 1), (1, 2)]);
    assert_eq!(level.kendalls_tau(), 0.0);
    assert_eq!(level.get_direction(), TrendDirection::Inconclusive);
}

#[test]
fn a_repeated_value_is_ignored_inside_the_collapse_window() {
    let limit = NON_PROBE.collapse_threshold;
    let inside = fed(NON_PROBE, &[(5, 0), (5, limit - 1)]).debug_state();
    assert_eq!(inside.samples, [sample(5, 0)]);
    assert_eq!(inside.num_samples, 2);
    // recorded, and then only the last of the equal ones at the front stays
    let outside = fed(NON_PROBE, &[(5, 0), (5, limit)]).debug_state();
    assert_eq!(outside.samples, [sample(5, limit)]);
}

#[test]
fn equal_values_after_the_front_stay() {
    let state = fed(
        NON_PROBE,
        &[(5, 0), (5, SECOND), (4, 2 * SECOND), (4, 3 * SECOND)],
    );
    assert_eq!(
        state.debug_state().samples,
        [
            sample(5, SECOND),
            sample(4, 2 * SECOND),
            sample(4, 3 * SECOND)
        ]
    );
}

#[test]
fn a_sample_as_old_as_the_validity_window_is_dropped() {
    let window = NON_PROBE.validity_window;
    let young = fed(NON_PROBE, &[(5, 0), (6, window - 1)]).debug_state();
    assert_eq!(young.samples, [sample(5, 0), sample(6, window - 1)]);
    let old = fed(NON_PROBE, &[(5, 0), (6, window)]).debug_state();
    assert_eq!(old.samples, [sample(6, window)]);
}

#[test]
fn only_the_required_samples_stay() {
    let state = fed(PROBE, &[(1, 0), (2, 1), (3, 2), (4, 3)]).debug_state();
    assert_eq!(state.samples, [sample(2, 1), sample(3, 2), sample(4, 3)]);
    assert_eq!(state.num_samples, 4);
}

#[test]
fn a_lowest_value_of_zero_counts_as_unset() {
    assert_eq!(fed(PROBE, &[(5, 0), (0, 1)]).get_lowest(), 0);
    let detector = fed(PROBE, &[(5, 0), (0, 1), (7, 2)]);
    assert_eq!((detector.get_lowest(), detector.get_highest()), (7, 7));
    // and a highest value never goes below 0
    let detector = fed(PROBE, &[(-5, 0)]);
    assert_eq!((detector.get_lowest(), detector.get_highest()), (-5, 0));
}

#[test]
fn a_seed_only_fills_an_empty_detector() {
    let mut detector = TrendDetector::new(PROBE, 0);
    detector.seed(9, 1);
    detector.seed(8, 2);
    let state = detector.debug_state();
    assert_eq!(state.samples, [sample(9, 1)]);
    assert_eq!((state.num_samples, state.lowest_value), (0, 0));
}

#[test]
fn values_and_times_at_the_limits() {
    let detector = fed(PROBE, &[(i64::MAX, i64::MIN), (0, 0), (i64::MIN, i64::MAX)]);
    // only the newest is inside the validity window
    assert_eq!(detector.debug_state().samples, [sample(i64::MIN, i64::MAX)]);
    assert_eq!(detector.get_lowest(), i64::MIN);
    assert_eq!(detector.get_highest(), i64::MAX);

    let detector = fed(PROBE, &[(i64::MAX, 0), (1, 1), (i64::MIN, 2)]);
    assert_eq!(detector.get_direction(), TrendDirection::Downward);
}

#[test]
fn zero_required_samples_keep_no_sample() {
    let config = TrendDetectorConfig {
        required_samples: 0,
        required_samples_min: 0,
        ..NON_PROBE
    };
    let detector = fed(config, &[(5, 0), (4, 1)]);
    assert!(detector.debug_state().samples.is_empty());
    assert_eq!(detector.get_direction(), TrendDirection::Inconclusive);
    assert!(detector.has_enough_samples());
    // without a pair the measure is 0, which is below a threshold of 1
    let config = TrendDetectorConfig {
        downward_trend_threshold: 1.0,
        ..config
    };
    let detector = fed(config, &[(5, 0)]);
    assert_eq!(detector.get_direction(), TrendDirection::Downward);
}

#[test]
fn floats_are_values_too() {
    let mut detector = TrendDetector::<f64>::new(PROBE, 0);
    for (value, at) in [(0.5, 0), (0.25, 1), (0.125, 2)] {
        detector.add_value(value, at);
    }
    assert_eq!(detector.get_direction(), TrendDirection::Downward);
    assert_eq!(
        (detector.get_lowest(), detector.get_highest()),
        (0.125, 0.5)
    );
}
