//! The trend detector, the NACK tracker, the channel observer and the estimator from REMB against
//! the cases recorded from LiveKit's Go code. The format is in `fixtures/README.md`. Every case is
//! replayed, and each part fails once at its end with the first differing step of every failing case.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use achilles_sfu::bwe::remotebwe::channel_observer::{
    ChannelCongestionReason, ChannelObserver, ChannelObserverConfig, ChannelObserverState,
    ChannelTrend,
};
use achilles_sfu::bwe::remotebwe::nack_tracker::{
    NackTracker, NackTrackerConfig, NackTrackerState,
};
use achilles_sfu::bwe::remotebwe::{RemoteBwe, RemoteBweConfig, RemoteBweState};
use achilles_sfu::bwe::{CongestionState, CongestionStateChange};
use achilles_sfu::ccutils::trenddetector::{
    TrendDetector, TrendDetectorConfig, TrendDetectorState, TrendDirection,
};
use common::{Step, float, go_float};
use serde_json::{Value, json};

/// Every profile of a part with its number of cases.
fn profiles(part: &str) -> &'static [(&'static str, usize)] {
    match part {
        "trenddetector" => &[
            ("collapse_limit", 2),
            ("configs", 6),
            ("falling_fast", 2),
            ("falling_slow", 2),
            ("random", 4),
            ("recovery", 2),
            ("rising", 2),
            ("seed", 2),
            ("steady", 2),
            ("tau_limit", 3),
            ("validity_limit", 2),
            ("values", 2),
            ("wait_limit", 3),
        ],
        "nacktracker" => &[
            ("counters", 2),
            ("no_window", 5),
            ("random", 4),
            ("ratio_limit", 2),
            ("window_limit", 2),
        ],
        "channelobserver" => &[("both", 2), ("estimate", 2), ("loss", 2), ("random", 4)],
        "remotebwe" => &[
            ("expected_usage", 7),
            ("falling_fast", 3),
            ("falling_slow", 3),
            ("gaps", 3),
            ("nack_ratio", 2),
            ("random", 6),
            ("recovery", 2),
            ("reset", 2),
            ("rising", 2),
            ("steady", 2),
            ("time_limits", 3),
            ("transitions", 3),
            ("values", 2),
        ],
        _ => panic!("no profiles for {part}"),
    }
}

fn run_part<T>(
    part: &str,
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&T) -> Value,
) {
    common::run_part(part, profiles(part), new, call, dump);
}

fn int(value: &Value) -> i64 {
    value
        .as_i64()
        .unwrap_or_else(|| panic!("a signed number that fits: {value}"))
}

fn uint<T: TryFrom<u64>>(value: &Value) -> T {
    value
        .as_u64()
        .and_then(|n| T::try_from(n).ok())
        .unwrap_or_else(|| panic!("an unsigned number that fits: {value}"))
}

/// An object with exactly these keys.
fn keys(value: &Value, expected: &[&str]) {
    let object = value.as_object().expect("an object");
    assert!(
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key)),
        "unknown keys in {value}"
    );
}

fn unknown(step: &Step<'_>) -> ! {
    panic!(
        "unknown step {} with {} inputs",
        step.name,
        step.inputs.len()
    )
}

fn trend_config(value: &Value) -> TrendDetectorConfig {
    keys(
        value,
        &[
            "required_samples",
            "required_samples_min",
            "downward_trend_threshold",
            "downward_trend_max_wait",
            "collapse_threshold",
            "validity_window",
        ],
    );
    TrendDetectorConfig {
        required_samples: uint(&value["required_samples"]),
        required_samples_min: uint(&value["required_samples_min"]),
        downward_trend_threshold: float(&value["downward_trend_threshold"]),
        downward_trend_max_wait: int(&value["downward_trend_max_wait"]),
        collapse_threshold: int(&value["collapse_threshold"]),
        validity_window: int(&value["validity_window"]),
    }
}

fn nack_config(value: &Value) -> NackTrackerConfig {
    keys(
        value,
        &[
            "window_min_duration",
            "window_max_duration",
            "ratio_threshold",
        ],
    );
    NackTrackerConfig {
        window_min_duration: int(&value["window_min_duration"]),
        window_max_duration: int(&value["window_max_duration"]),
        ratio_threshold: float(&value["ratio_threshold"]),
    }
}

// The `config` of each state is what the test passed in and is not in the Go dump.

fn trend_state(state: TrendDetectorState<i64>) -> Value {
    let TrendDetectorState {
        config: _,
        start_time,
        num_samples,
        samples,
        lowest_value,
        highest_value,
        direction,
    } = state;
    let samples: Vec<Value> = samples.iter().map(|s| json!([s.value, s.at])).collect();
    json!({
        "start_time": start_time,
        "num_samples": num_samples,
        "samples": samples,
        "lowest_value": lowest_value,
        "highest_value": highest_value,
        "direction": direction_name(direction),
    })
}

fn nack_state(state: NackTrackerState) -> Value {
    let NackTrackerState {
        config: _,
        window_start_time,
        packets,
        repeated_nacks,
    } = state;
    json!({
        "window_start_time": window_start_time,
        "packets": packets,
        "repeated_nacks": repeated_nacks,
    })
}

fn observer_state(state: ChannelObserverState) -> Value {
    let ChannelObserverState {
        config: _,
        estimate_trend,
        nack_tracker,
    } = state;
    json!({
        "estimate_trend": trend_state(estimate_trend),
        "nack_tracker": nack_state(nack_tracker),
    })
}

fn remote_state(state: RemoteBweState) -> Value {
    let RemoteBweState {
        config: _,
        last_received_estimate,
        last_expected_bandwidth_usage,
        committed_channel_capacity,
        congestion_state,
        congestion_state_switched_at,
        rtt,
        channel_observer,
    } = state;
    json!({
        "last_received_estimate": last_received_estimate,
        "last_expected_bandwidth_usage": last_expected_bandwidth_usage,
        "committed_channel_capacity": committed_channel_capacity,
        "congestion_state": state_name(congestion_state),
        "congestion_state_switched_at": congestion_state_switched_at,
        "rtt": go_float(rtt),
        "channel_observer": observer_state(channel_observer),
    })
}

fn direction_name(direction: TrendDirection) -> &'static str {
    match direction {
        TrendDirection::Inconclusive => "inconclusive",
        TrendDirection::Upward => "upward",
        TrendDirection::Downward => "downward",
    }
}

fn state_name(state: CongestionState) -> &'static str {
    match state {
        CongestionState::None => "none",
        CongestionState::EarlyWarning => "early_warning",
        CongestionState::Congested => "congested",
    }
}

fn trend_names((trend, reason): (ChannelTrend, ChannelCongestionReason)) -> Vec<Value> {
    let trend = match trend {
        ChannelTrend::Inconclusive => "inconclusive",
        ChannelTrend::Clearing => "clearing",
        ChannelTrend::Congesting => "congesting",
    };
    let reason = match reason {
        ChannelCongestionReason::None => "none",
        ChannelCongestionReason::Estimate => "estimate",
        ChannelCongestionReason::Loss => "loss",
    };
    vec![json!(trend), json!(reason)]
}

/// The list of calls a step caused, as one output.
fn calls(change: Option<CongestionStateChange>) -> Vec<Value> {
    let calls: Vec<Value> = change
        .iter()
        .map(|change| {
            json!([
                state_name(change.from),
                state_name(change.to),
                change.estimated_available_channel_capacity
            ])
        })
        .collect();
    vec![Value::from(calls)]
}

#[test]
fn trenddetector() {
    run_part(
        "trenddetector",
        |init| {
            keys(init, &["now", "config"]);
            TrendDetector::<i64>::new(trend_config(&init["config"]), int(&init["now"]))
        },
        |detector, step| match (step.name, step.inputs) {
            ("add_value", [now, value]) => {
                detector.add_value(int(value), int(now));
                vec![]
            }
            ("seed", [now, value]) => {
                detector.seed(int(value), int(now));
                vec![]
            }
            ("get_lowest", [_now]) => vec![json!(detector.get_lowest())],
            ("get_highest", [_now]) => vec![json!(detector.get_highest())],
            ("get_direction", [_now]) => vec![json!(direction_name(detector.get_direction()))],
            ("has_enough_samples", [_now]) => vec![json!(detector.has_enough_samples())],
            ("kendalls_tau", [_now]) => vec![json!(go_float(detector.kendalls_tau()))],
            _ => unknown(step),
        },
        |detector| trend_state(detector.debug_state()),
    );
}

#[test]
fn nacktracker() {
    run_part(
        "nacktracker",
        |init| {
            keys(init, &["now", "config"]);
            // Go's constructor reads no clock
            int(&init["now"]);
            NackTracker::new(nack_config(&init["config"]))
        },
        |tracker, step| match (step.name, step.inputs) {
            ("add", [now, packets, repeated_nacks]) => {
                tracker.add(uint(packets), uint(repeated_nacks), int(now));
                vec![]
            }
            ("get_ratio", [_now]) => vec![json!(go_float(tracker.get_ratio()))],
            ("is_triggered", [now]) => vec![json!(tracker.is_triggered(int(now)))],
            _ => unknown(step),
        },
        |tracker| nack_state(tracker.debug_state()),
    );
}

#[test]
fn channelobserver() {
    run_part(
        "channelobserver",
        |init| {
            keys(init, &["now", "config"]);
            let config = &init["config"];
            keys(config, &["estimate", "nack"]);
            let config = ChannelObserverConfig {
                estimate: trend_config(&config["estimate"]),
                nack: nack_config(&config["nack"]),
            };
            ChannelObserver::new(config, int(&init["now"]))
        },
        |observer, step| match (step.name, step.inputs) {
            ("add_estimate", [now, estimate]) => {
                observer.add_estimate(int(estimate), int(now));
                vec![]
            }
            ("add_nack", [now, packets, repeated_nacks]) => {
                observer.add_nack(uint(packets), uint(repeated_nacks), int(now));
                vec![]
            }
            ("get_trend", [now]) => trend_names(observer.get_trend(int(now))),
            ("get_lowest_estimate", [_now]) => vec![json!(observer.get_lowest_estimate())],
            ("get_highest_estimate", [_now]) => vec![json!(observer.get_highest_estimate())],
            ("has_enough_estimate_samples", [_now]) => {
                vec![json!(observer.has_enough_estimate_samples())]
            }
            ("get_nack_ratio", [_now]) => vec![json!(go_float(observer.get_nack_ratio()))],
            _ => unknown(step),
        },
        |observer| observer_state(observer.debug_state()),
    );
}

#[test]
fn remotebwe() {
    run_part(
        "remotebwe",
        |init| {
            keys(init, &["now"]);
            RemoteBwe::new(RemoteBweConfig::default(), int(&init["now"]))
        },
        |bwe, step| match (step.name, step.inputs) {
            ("handle_remb", [now, estimate, usage, packets, repeated_nacks]) => {
                let change = bwe.handle_remb(
                    int(estimate),
                    int(usage),
                    uint(packets),
                    uint(repeated_nacks),
                    int(now),
                );
                calls(change)
            }
            ("update_rtt", [_now, rtt]) => {
                bwe.update_rtt(float(rtt));
                calls(None)
            }
            ("reset", [now]) => {
                bwe.reset(int(now));
                calls(None)
            }
            ("congestion_state", [_now]) => vec![json!(state_name(bwe.congestion_state()))],
            _ => unknown(step),
        },
        |bwe| {
            let state = bwe.debug_state();
            assert_eq!(
                state.committed_channel_capacity,
                bwe.committed_channel_capacity()
            );
            remote_state(state)
        },
    );
}
