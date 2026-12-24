//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{DEFAULT_PROBE_REGULATOR_CONFIG, ProbeRegulator, ProbeRegulatorConfig};
use crate::ccutils::probe_signal::ProbeSignal;

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;

fn regulator() -> ProbeRegulator {
    ProbeRegulator::new(ProbeRegulatorConfig::default(), 0)
}

#[test]
fn the_defaults_are_those_of_livekit() {
    assert_eq!(
        ProbeRegulatorConfig::default(),
        ProbeRegulatorConfig {
            base_interval: 3_000 * MS,
            backoff_factor: 1.5,
            max_interval: 120_000 * MS,
            min_duration: 200 * MS,
            max_duration: 20_000 * MS,
            duration_increase_factor: 1.5,
        }
    );
}

#[test]
fn a_new_regulator_allows_a_probe_one_tick_later() {
    let regulator = ProbeRegulator::new(DEFAULT_PROBE_REGULATOR_CONFIG, 7);
    assert!(!regulator.can_probe(6));
    assert!(!regulator.can_probe(7));
    assert!(regulator.can_probe(8));
    assert_eq!(regulator.probe_duration(), 200 * MS);

    let state = regulator.debug_state();
    assert_eq!(state.config, DEFAULT_PROBE_REGULATOR_CONFIG);
    assert_eq!(
        (state.probe_interval, state.next_probe_earliest_at),
        (3 * SECOND, 7)
    );
}

#[test]
fn congestion_makes_the_wait_longer_up_to_the_limit() {
    let mut regulator = regulator();
    // half a millisecond is cut each time
    let waits = [
        4_500, 6_750, 10_125, 15_187, 22_780, 34_170, 51_255, 76_882, 115_323, 120_000, 120_000,
    ];
    for wait in waits {
        regulator.probe_signal(ProbeSignal::Congesting, Some(0), 5);
        let state = regulator.debug_state();
        assert_eq!(state.probe_interval, wait * MS);
        assert_eq!(state.next_probe_earliest_at, wait * MS);
        assert_eq!(state.probe_duration, 200 * MS);
    }
}

#[test]
fn a_good_probe_makes_the_next_one_longer_up_to_the_limit() {
    let mut regulator = regulator();
    let durations = [
        300, 450, 675, 1_012, 1_518, 2_277, 3_415, 5_122, 7_683, 11_524, 17_286, 20_000, 20_000,
    ];
    for (i, duration) in durations.into_iter().enumerate() {
        // everything but congestion counts as good
        let signal = if i.is_multiple_of(2) {
            ProbeSignal::NotCongesting
        } else {
            ProbeSignal::Inconclusive
        };
        regulator.probe_signal(signal, Some(0), 5);
        assert_eq!(regulator.probe_duration(), duration * MS);
        assert_eq!(regulator.debug_state().probe_interval, 3 * SECOND);
    }
}

#[test]
fn each_signal_takes_back_what_the_other_raised() {
    let mut regulator = regulator();
    regulator.probe_signal(ProbeSignal::NotCongesting, None, 0);
    regulator.probe_signal(ProbeSignal::Congesting, None, 0);
    let state = regulator.debug_state();
    assert_eq!(
        (state.probe_interval, state.probe_duration),
        (4_500 * MS, 200 * MS)
    );
    regulator.probe_signal(ProbeSignal::Inconclusive, None, 0);
    let state = regulator.debug_state();
    assert_eq!(
        (state.probe_interval, state.probe_duration),
        (3_000 * MS, 300 * MS)
    );
}

#[test]
fn the_wait_counts_from_the_base_time_or_from_now() {
    let mut regulator = regulator();
    regulator.probe_signal(ProbeSignal::NotCongesting, Some(SECOND), 2 * SECOND);
    assert!(!regulator.can_probe(4 * SECOND - 1));
    assert!(!regulator.can_probe(4 * SECOND));
    assert!(regulator.can_probe(4 * SECOND + 1));

    regulator.probe_signal(ProbeSignal::NotCongesting, None, 2 * SECOND);
    assert!(!regulator.can_probe(5 * SECOND));
    assert!(regulator.can_probe(5 * SECOND + 1));

    // time 0 is a time here, not Go's zero time
    regulator.probe_signal(ProbeSignal::NotCongesting, Some(0), 2 * SECOND);
    assert!(regulator.can_probe(3 * SECOND + 1));
}

#[test]
fn only_whole_milliseconds_are_multiplied() {
    let config = ProbeRegulatorConfig {
        base_interval: 1_999_999,
        min_duration: 1_999_999,
        ..DEFAULT_PROBE_REGULATOR_CONFIG
    };
    let mut regulator = ProbeRegulator::new(config, 0);
    // 1 ms times 1.5 is cut to 1 ms, so neither ever grows
    regulator.probe_signal(ProbeSignal::Congesting, Some(0), 0);
    assert_eq!(regulator.debug_state().probe_interval, MS);
    regulator.probe_signal(ProbeSignal::NotCongesting, Some(0), 0);
    assert_eq!(regulator.probe_duration(), MS);
    // the base interval itself is not cut
    assert_eq!(regulator.debug_state().probe_interval, 1_999_999);
}

#[test]
fn a_config_of_zeros_and_one_without_numbers_do_not_panic() {
    let zeros = ProbeRegulatorConfig {
        base_interval: 0,
        backoff_factor: 0.0,
        max_interval: 0,
        min_duration: 0,
        max_duration: 0,
        duration_increase_factor: 0.0,
    };
    let mut regulator = ProbeRegulator::new(zeros, 9);
    regulator.probe_signal(ProbeSignal::Congesting, None, 9);
    regulator.probe_signal(ProbeSignal::NotCongesting, None, 9);
    let state = regulator.debug_state();
    assert_eq!((state.probe_interval, state.probe_duration), (0, 0));
    assert!(!regulator.can_probe(9));

    // -2^63 is a multiple of 2^63, so times 1,000,000 it wraps to 0
    let config = ProbeRegulatorConfig {
        backoff_factor: f64::NAN,
        ..DEFAULT_PROBE_REGULATOR_CONFIG
    };
    let mut regulator = ProbeRegulator::new(config, 0);
    regulator.probe_signal(ProbeSignal::Congesting, Some(4), 9);
    let state = regulator.debug_state();
    assert_eq!((state.probe_interval, state.next_probe_earliest_at), (0, 4));
}
