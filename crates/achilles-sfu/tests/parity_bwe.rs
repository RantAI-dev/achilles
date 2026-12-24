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

use std::fmt::Write as _;
use std::panic::{AssertUnwindSafe, catch_unwind};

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
use common::{Step, case_files, float, go_float, mismatch, state_after, steps};
use serde_json::{Value, json};

/// Every field that differs, by its path, so a field one side does not have is named.
fn differences(go: &Value, rust: &Value, at: &str, found: &mut Vec<String>) {
    match (go, rust) {
        (Value::Object(go), Value::Object(rust)) => {
            for (key, value) in go {
                let path = format!("{at}.{key}");
                match rust.get(key) {
                    Some(other) => differences(value, other, &path, found),
                    None => found.push(format!("field {path} of the Go dump is missing in Rust")),
                }
            }
            for key in rust.keys().filter(|key| !go.contains_key(*key)) {
                found.push(format!("field {at}.{key} is not in the Go dump"));
            }
        }
        (Value::Array(go), Value::Array(rust)) if go.len() == rust.len() => {
            for (index, (value, other)) in go.iter().zip(rust).enumerate() {
                differences(value, other, &format!("{at}[{index}]"), found);
            }
        }
        _ if go != rust => found.push(format!("{at}: Go {go}, Rust {rust}")),
        _ => {}
    }
}

fn compare(
    case: &Value,
    step: &Step<'_>,
    what: &str,
    go: &Value,
    rust: &Value,
) -> Result<(), String> {
    if go == rust {
        return Ok(());
    }
    let mut found = Vec::new();
    differences(go, rust, "", &mut found);
    Err(format!(
        "{}\n  {}",
        mismatch(case, step, what, go, rust),
        found.join("\n  ")
    ))
}

/// A panic of the port or of the replay is the failure of one case, not the end of the run.
fn guarded<T>(run: impl FnOnce() -> T) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|cause| {
        let text = cause
            .downcast_ref::<&str>()
            .map(|text| (*text).to_owned())
            .or_else(|| cause.downcast_ref::<String>().cloned());
        format!("panic: {}", text.unwrap_or_default())
    })
}

/// One case up to its first difference.
fn replay<T>(
    case: &Value,
    new: &impl Fn(&Value) -> T,
    call: &impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: &impl Fn(&T) -> Value,
) -> Result<(), String> {
    let id = &case["id"];
    let mut object =
        guarded(|| new(&case["init"])).map_err(|e| format!("{id} init {}: {e}", case["init"]))?;
    let steps = steps(case);
    let mut dumps = 0;
    for step in &steps {
        let go = Value::from(step.outputs.to_vec());
        let rust = guarded(|| Value::from(call(&mut object, step)))
            .map_err(|e| mismatch(case, step, "replay", &go, &json!(e)))?;
        compare(case, step, "output", &go, &rust)?;
        if let Some(go) = state_after(case, step.number) {
            dumps += 1;
            compare(case, step, "state", go, &dump(&object))?;
        }
    }
    let recorded = case["state"].as_array().expect("state is an array").len();
    if dumps != recorded {
        return Err(format!("{id}: {dumps} of {recorded} state dumps compared"));
    }
    let last = steps.last().ok_or_else(|| format!("{id}: no steps"))?;
    compare(case, last, "final state", &case["final"], &dump(&object))
}

fn run_part<T>(
    part: &str,
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&T) -> Value,
) {
    let (mut passed, mut total) = (0, 0);
    let mut report = String::new();
    for file in case_files(part) {
        let profile = file.path.file_stem().unwrap().to_string_lossy();
        assert!(
            file.header["part"] == part && file.header["cases"] == file.cases.len(),
            "{}: header {} does not fit the file",
            file.path.display(),
            file.header
        );
        let mut good = 0;
        let mut failures = String::new();
        for case in &file.cases {
            let result = guarded(|| replay(case, &new, &call, &dump))
                .map_err(|e| format!("{}: {e}", case["id"]))
                .and_then(|result| result);
            match result {
                Ok(()) => good += 1,
                Err(text) => writeln!(failures, "{text}").unwrap(),
            }
        }
        writeln!(
            report,
            "parity {part}/{profile}: {good} of {} cases\n{failures}",
            file.cases.len()
        )
        .unwrap();
        passed += good;
        total += file.cases.len();
    }
    println!("{report}parity {part}: {passed} of {total} cases");
    assert!(total > 0, "parity {part}: no cases");
    assert!(passed == total, "parity {part}: {passed} of {total} cases");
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
