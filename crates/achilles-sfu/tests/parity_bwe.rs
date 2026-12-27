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

use achilles_sfu::bwe::CongestionStateChange;
use achilles_sfu::bwe::remotebwe::channel_observer::{
    ChannelCongestionReason, ChannelObserver, ChannelObserverConfig, ChannelTrend,
};
use achilles_sfu::bwe::remotebwe::nack_tracker::{NackTracker, NackTrackerConfig};
use achilles_sfu::bwe::remotebwe::probe_controller::{ProbeController, ProbeControllerConfig};
use achilles_sfu::bwe::remotebwe::{RemoteBwe, RemoteBweConfig};
use achilles_sfu::ccutils::probe_signal::ProbeSignal;
use achilles_sfu::ccutils::prober::PROBE_CLUSTER_INFO_INVALID;
use achilles_sfu::ccutils::trenddetector::{TrendDetector, TrendDetectorConfig};
use common::bwe::{
    controller_state, direction_name, nack_state, observer_state, remote_state, state_name,
    trend_state,
};
use common::cluster::{cluster, cluster_value, signal};
use common::values::{flag, int, keys, time, uint};
use common::{float, go_float, run_part, unknown};
use serde_json::{Value, json};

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
        &[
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
        &[
            ("counters", 2),
            ("no_window", 5),
            ("random", 4),
            ("ratio_limit", 2),
            ("window_limit", 2),
        ],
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
        &[
            ("both", 2),
            ("estimate", 2),
            ("loss", 2),
            ("random", 4),
            ("seed", 1),
        ],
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
            ("seed_estimate", [now, estimate]) => {
                observer.seed_estimate(int(estimate), int(now));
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
        &[
            ("cycle", 2),
            ("goal", 1),
            ("other_cluster", 2),
            ("random", 4),
            ("rtt", 1),
            ("rtt_zero", 1),
            ("settle_limit", 1),
        ],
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
        &[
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
