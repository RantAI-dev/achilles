//! The trend detector, the NACK tracker, the channel observer, the probe controller and the estimator
//! from REMB against the cases recorded from LiveKit's Go code. The format is in `fixtures/README.md`. Every case is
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
use achilles_sfu::bwe::remotebwe::probe_controller::{
    ProbeController, ProbeControllerConfig, ProbeControllerPhase, ProbeControllerState,
};
use achilles_sfu::bwe::remotebwe::{RemoteBwe, RemoteBweConfig, RemoteBweState};
use achilles_sfu::bwe::{CongestionState, CongestionStateChange};
use achilles_sfu::ccutils::probe_regulator::ProbeRegulatorState;
use achilles_sfu::ccutils::probe_signal::ProbeSignal;
use achilles_sfu::ccutils::prober::{
    PROBE_CLUSTER_INFO_INVALID, ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo,
    ProbeClusterResult,
};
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
        "probecontroller" => &[
            ("cycle", 2),
            ("goal", 1),
            ("other_cluster", 2),
            ("random", 4),
            ("rtt", 1),
            ("settle_limit", 1),
        ],
        "remotebwe" => &[
            ("expected_usage", 7),
            ("falling_fast", 3),
            ("falling_slow", 3),
            ("gaps", 3),
            ("nack_burst_continues", 4),
            ("nack_burst_ends", 4),
            ("nack_ratio", 2),
            ("probe_congested", 2),
            ("probe_edges", 2),
            ("probe_freeze", 2),
            ("probe_goal", 2),
            ("probe_loss", 1),
            ("probe_random", 4),
            ("probe_reset", 1),
            ("probe_short", 2),
            ("random", 6),
            ("recorded", 4),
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

fn flag(value: &Value) -> bool {
    value.as_bool().expect("a boolean")
}

/// A time, or `null` for one that is not set.
fn time(value: &Value) -> Option<i64> {
    (!value.is_null()).then(|| int(value))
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

fn id(value: &Value) -> ProbeClusterId {
    let number = value.as_u64().and_then(|n| u32::try_from(n).ok());
    ProbeClusterId(number.unwrap_or_else(|| panic!("the number of a cluster: {value}")))
}

fn goal(value: &Value) -> ProbeClusterGoal {
    keys(
        value,
        &[
            "available_bandwidth_bps",
            "expected_usage_bps",
            "desired_bps",
            "duration",
            "desired_bytes",
        ],
    );
    ProbeClusterGoal {
        available_bandwidth_bps: int(&value["available_bandwidth_bps"]),
        expected_usage_bps: int(&value["expected_usage_bps"]),
        desired_bps: int(&value["desired_bps"]),
        duration: int(&value["duration"]),
        desired_bytes: int(&value["desired_bytes"]),
    }
}

fn result(value: &Value) -> ProbeClusterResult {
    keys(
        value,
        &[
            "start_time",
            "end_time",
            "packets_probe",
            "bytes_probe",
            "packets_non_probe_primary",
            "bytes_non_probe_primary",
            "packets_non_probe_rtx",
            "bytes_non_probe_rtx",
            "is_completed",
        ],
    );
    ProbeClusterResult {
        start_time: time(&value["start_time"]),
        end_time: time(&value["end_time"]),
        packets_probe: int(&value["packets_probe"]),
        bytes_probe: int(&value["bytes_probe"]),
        packets_non_probe_primary: int(&value["packets_non_probe_primary"]),
        bytes_non_probe_primary: int(&value["bytes_non_probe_primary"]),
        packets_non_probe_rtx: int(&value["packets_non_probe_rtx"]),
        bytes_non_probe_rtx: int(&value["bytes_non_probe_rtx"]),
        is_completed: flag(&value["is_completed"]),
    }
}

/// A probe cluster, `null` for the empty one.
fn cluster(value: &Value) -> ProbeClusterInfo {
    if value.is_null() {
        return PROBE_CLUSTER_INFO_INVALID;
    }
    keys(value, &["id", "created_at", "goal", "result"]);
    ProbeClusterInfo {
        id: id(&value["id"]),
        created_at: time(&value["created_at"]),
        goal: goal(&value["goal"]),
        result: result(&value["result"]),
    }
}

fn cluster_value(info: ProbeClusterInfo) -> Value {
    if info == PROBE_CLUSTER_INFO_INVALID {
        return Value::Null;
    }
    let ProbeClusterInfo {
        id,
        created_at,
        goal,
        result,
    } = info;
    let ProbeClusterGoal {
        available_bandwidth_bps,
        expected_usage_bps,
        desired_bps,
        duration,
        desired_bytes,
    } = goal;
    let ProbeClusterResult {
        start_time,
        end_time,
        packets_probe,
        bytes_probe,
        packets_non_probe_primary,
        bytes_non_probe_primary,
        packets_non_probe_rtx,
        bytes_non_probe_rtx,
        is_completed,
    } = result;
    json!({
        "id": id.0,
        "created_at": created_at,
        "goal": {
            "available_bandwidth_bps": available_bandwidth_bps,
            "expected_usage_bps": expected_usage_bps,
            "desired_bps": desired_bps,
            "duration": duration,
            "desired_bytes": desired_bytes,
        },
        "result": {
            "start_time": start_time,
            "end_time": end_time,
            "packets_probe": packets_probe,
            "bytes_probe": bytes_probe,
            "packets_non_probe_primary": packets_non_probe_primary,
            "bytes_non_probe_primary": bytes_non_probe_primary,
            "packets_non_probe_rtx": packets_non_probe_rtx,
            "bytes_non_probe_rtx": bytes_non_probe_rtx,
            "is_completed": is_completed,
        },
    })
}

fn signal(value: &Value) -> ProbeSignal {
    match value.as_str() {
        Some("inconclusive") => ProbeSignal::Inconclusive,
        Some("congesting") => ProbeSignal::Congesting,
        Some("not_congesting") => ProbeSignal::NotCongesting,
        _ => panic!("unknown signal {value}"),
    }
}

fn signal_name(signal: ProbeSignal) -> &'static str {
    match signal {
        ProbeSignal::Inconclusive => "inconclusive",
        ProbeSignal::Congesting => "congesting",
        ProbeSignal::NotCongesting => "not_congesting",
    }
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

fn controller_state(state: ProbeControllerState) -> Value {
    // Go only logs what the counters count
    let ProbeControllerState {
        config: _,
        state,
        state_switched_at,
        pci,
        rtt,
        probe_regulator,
        counters: _,
    } = state;
    let ProbeRegulatorState {
        config: _,
        probe_interval,
        probe_duration,
        next_probe_earliest_at,
    } = probe_regulator;
    let state = match state {
        ProbeControllerPhase::None => "none",
        ProbeControllerPhase::Probing => "probing",
        ProbeControllerPhase::Hangover => "hangover",
    };
    json!({
        "state": state,
        "state_switched_at": state_switched_at,
        "pci": cluster_value(pci),
        "rtt": go_float(rtt),
        "probe_regulator": {
            "probe_interval": probe_interval,
            "probe_duration": probe_duration,
            "next_probe_earliest_at": next_probe_earliest_at,
        },
    })
}

/// `with_probe` is whether the dump of the case has the probe controller.
fn remote_state(state: RemoteBweState, with_probe: bool) -> Value {
    let RemoteBweState {
        config: _,
        last_received_estimate,
        last_expected_bandwidth_usage,
        committed_channel_capacity,
        congestion_state,
        congestion_state_switched_at,
        rtt,
        channel_observer,
        probe_controller,
    } = state;
    let mut dump = json!({
        "last_received_estimate": last_received_estimate,
        "last_expected_bandwidth_usage": last_expected_bandwidth_usage,
        "committed_channel_capacity": committed_channel_capacity,
        "congestion_state": state_name(congestion_state),
        "congestion_state_switched_at": congestion_state_switched_at,
        "rtt": go_float(rtt),
        "channel_observer": observer_state(channel_observer),
    });
    if with_probe {
        dump["probe_controller"] = controller_state(probe_controller);
    }
    dump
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
fn probecontroller() {
    run_part(
        "probecontroller",
        |init| {
            keys(init, &["now"]);
            ProbeController::new(ProbeControllerConfig::default(), int(&init["now"]))
        },
        |controller, step| match (step.name, step.inputs) {
            ("update_rtt", [_now, rtt]) => {
                controller.update_rtt(float(rtt));
                vec![]
            }
            ("get_rtt", [_now]) => vec![json!(go_float(controller.get_rtt()))],
            ("can_probe", [now]) => vec![json!(controller.can_probe(int(now)))],
            ("is_in_probe", [_now]) => vec![json!(controller.is_in_probe())],
            ("probe_duration", [_now]) => vec![json!(controller.probe_duration())],
            ("probe_cluster_starting", [now, info]) => {
                controller.probe_cluster_starting(cluster(info), int(now));
                vec![]
            }
            ("probe_cluster_done", [now, info]) => {
                controller.probe_cluster_done(cluster(info), int(now));
                vec![]
            }
            ("probe_cluster_is_goal_reached", [_now, estimate]) => {
                vec![json!(
                    controller.probe_cluster_is_goal_reached(int(estimate))
                )]
            }
            ("maybe_finalize_probe", [now]) => {
                let info = controller.maybe_finalize_probe(int(now));
                let value = cluster_value(info.unwrap_or(PROBE_CLUSTER_INFO_INVALID));
                vec![value, json!(info.is_some())]
            }
            ("probe_signal", [now, name, base_time]) => {
                controller.probe_signal(signal(name), time(base_time), int(now));
                vec![]
            }
            _ => unknown(step),
        },
        |controller| controller_state(controller.debug_state()),
    );
}

#[test]
fn remotebwe() {
    run_part(
        "remotebwe",
        |init| {
            let with_probe = init.get("probe").is_some_and(flag);
            if with_probe {
                keys(init, &["now", "probe"]);
            } else {
                keys(init, &["now"]);
            }
            let bwe = RemoteBwe::new(RemoteBweConfig::default(), int(&init["now"]));
            (bwe, with_probe)
        },
        |(bwe, _), step| match (step.name, step.inputs) {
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
            ("can_probe", [now]) => vec![json!(bwe.can_probe(int(now)))],
            ("probe_duration", [_now]) => vec![json!(bwe.probe_duration())],
            ("probe_cluster_starting", [now, info]) => {
                bwe.probe_cluster_starting(cluster(info), int(now));
                calls(None)
            }
            ("probe_cluster_done", [now, info]) => {
                bwe.probe_cluster_done(cluster(info), int(now));
                calls(None)
            }
            ("probe_cluster_is_goal_reached", [_now]) => {
                vec![json!(bwe.probe_cluster_is_goal_reached())]
            }
            ("probe_cluster_finalize", [now]) => {
                let result = bwe.probe_cluster_finalize(int(now));
                let (signal, capacity) = result.unwrap_or((ProbeSignal::Inconclusive, 0));
                let mut outputs = calls(None);
                outputs.push(json!(signal_name(signal)));
                outputs.push(json!(capacity));
                outputs.push(json!(result.is_some()));
                outputs
            }
            _ => unknown(step),
        },
        |(bwe, with_probe)| {
            let state = bwe.debug_state();
            assert_eq!(
                state.committed_channel_capacity,
                bwe.committed_channel_capacity()
            );
            remote_state(state, *with_probe)
        },
    );
}
