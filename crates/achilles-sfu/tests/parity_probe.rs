//! The probe regulator, the probe observer and the prober against the cases recorded from LiveKit's
//! Go code. The format is in `fixtures/README.md`. Every case is replayed, and each part fails once
//! at its end with the first differing step of every failing case.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use achilles_sfu::ccutils::probe_regulator::{
    ProbeRegulator, ProbeRegulatorConfig, ProbeRegulatorState,
};
use achilles_sfu::ccutils::probe_signal::ProbeSignal;
use achilles_sfu::ccutils::prober::{
    PROBE_CLUSTER_INFO_INVALID, ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo,
    ProbeClusterMode, ProbeClusterResult, Prober, ProberCall, ProberEvent, ProberState,
};
use achilles_sfu::ccutils::prober_cluster::{Bucket, ClusterState};
use achilles_sfu::pacer::probe_observer::{ProbeObserver, ProbeObserverState};
use common::{Step, float, run_part};
use serde_json::{Value, json};

fn int(value: &Value) -> i64 {
    value
        .as_i64()
        .unwrap_or_else(|| panic!("a signed number that fits: {value}"))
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

fn regulator_config(value: &Value) -> ProbeRegulatorConfig {
    keys(
        value,
        &[
            "base_interval",
            "backoff_factor",
            "max_interval",
            "min_duration",
            "max_duration",
            "duration_increase_factor",
        ],
    );
    ProbeRegulatorConfig {
        base_interval: int(&value["base_interval"]),
        backoff_factor: float(&value["backoff_factor"]),
        max_interval: int(&value["max_interval"]),
        min_duration: int(&value["min_duration"]),
        max_duration: int(&value["max_duration"]),
        duration_increase_factor: float(&value["duration_increase_factor"]),
    }
}

fn signal(value: &Value) -> ProbeSignal {
    match value.as_str() {
        Some("inconclusive") => ProbeSignal::Inconclusive,
        Some("congesting") => ProbeSignal::Congesting,
        Some("not_congesting") => ProbeSignal::NotCongesting,
        _ => panic!("unknown signal {value}"),
    }
}

#[test]
fn proberegulator() {
    run_part(
        "proberegulator",
        &[
            ("configs", 5),
            ("congesting", 1),
            ("earliest", 3),
            ("good", 2),
            ("random", 3),
        ],
        |init| {
            keys(init, &["now", "config"]);
            ProbeRegulator::new(regulator_config(&init["config"]), int(&init["now"]))
        },
        |regulator, step| match (step.name, step.inputs) {
            ("can_probe", [now]) => vec![json!(regulator.can_probe(int(now)))],
            ("probe_duration", [_now]) => vec![json!(regulator.probe_duration())],
            ("probe_signal", [now, name, base_time]) => {
                regulator.probe_signal(signal(name), time(base_time), int(now));
                vec![]
            }
            _ => unknown(step),
        },
        |regulator| {
            // the `config` is what the test passed in and is not in the Go dump
            let ProbeRegulatorState {
                config: _,
                probe_interval,
                probe_duration,
                next_probe_earliest_at,
            } = regulator.debug_state();
            json!({
                "probe_interval": probe_interval,
                "probe_duration": probe_duration,
                "next_probe_earliest_at": next_probe_earliest_at,
            })
        },
    );
}

#[test]
fn probeobserver() {
    /// The clusters the listener heard are complete, as one output.
    fn calls(complete: Option<ProbeClusterId>) -> Value {
        Value::from(complete.iter().map(|id| json!(id.0)).collect::<Vec<_>>())
    }

    run_part(
        "probeobserver",
        &[
            ("bytes_last", 2),
            ("ended", 2),
            ("other_cluster", 2),
            ("random", 3),
            ("time_last", 2),
        ],
        |init| {
            keys(init, &["now"]);
            // Go's constructor reads no clock
            int(&init["now"]);
            ProbeObserver::new()
        },
        |observer, step| match (step.name, step.inputs) {
            ("start_probe_cluster", [now, info]) => {
                observer.start_probe_cluster(cluster(info), int(now));
                vec![calls(None)]
            }
            ("end_probe_cluster", [now, number]) => {
                let info = observer.end_probe_cluster(id(number), int(now));
                vec![calls(None), cluster_value(info)]
            }
            ("record_packet", [now, size, is_rtx, number, is_probe]) => {
                let complete = observer.record_packet(
                    int(size),
                    flag(is_rtx),
                    id(number),
                    flag(is_probe),
                    int(now),
                );
                vec![calls(complete)]
            }
            _ => unknown(step),
        },
        |observer| {
            // Go only logs what the counters count
            let ProbeObserverState {
                is_in_probe,
                pci,
                counters: _,
            } = observer.debug_state();
            json!({ "is_in_probe": is_in_probe, "pci": cluster_value(pci) })
        },
    );
}

/// The recorder's clock stands still but for `advance_to`, so the time of a step is kept here.
struct ProberRun {
    now: i64,
    prober: Prober,
    /// Gets the same calls, but is asked at each wake-up it names instead of once per step.
    woken: Prober,
}

impl ProberRun {
    /// Everything the listener heard since the step before, up to and including now.
    fn heard(&mut self) -> Value {
        let events = self.prober.process(self.now);
        let mut woken = Vec::new();
        while let Some(at) = self.woken.next_wake_up().filter(|at| *at <= self.now) {
            woken.extend(self.woken.process(at));
        }
        // what a call other than a wake-up told the listener
        woken.extend(self.woken.process(self.now));
        assert_eq!(events, woken, "it depends on when the caller asks");
        Value::from(events.into_iter().map(event_value).collect::<Vec<_>>())
    }

    /// The same call on both, which have to answer the same.
    fn both<T: PartialEq + std::fmt::Debug>(&mut self, call: impl Fn(&mut Prober, i64) -> T) -> T {
        let answer = call(&mut self.prober, self.now);
        assert_eq!(answer, call(&mut self.woken, self.now));
        answer
    }
}

fn event_value(event: ProberEvent) -> Value {
    let ProberEvent { at, call } = event;
    match call {
        ProberCall::ProbeClusterSwitch(info) => {
            json!([at, "probe_cluster_switch", cluster_value(info)])
        }
        ProberCall::SendProbe(bytes) => json!([at, "send_probe", bytes]),
    }
}

fn mode(value: &Value) -> ProbeClusterMode {
    match value.as_str() {
        Some("uniform") => ProbeClusterMode::Uniform,
        Some("linear_chirp") => ProbeClusterMode::LinearChirp,
        _ => panic!("unknown mode {value}"),
    }
}

fn prober_state(state: ProberState) -> Value {
    let ProberState {
        cluster_id,
        clusters,
        active_cluster,
    } = state;
    let clusters: Vec<Value> = clusters.into_iter().map(cluster_state).collect();
    json!({
        "cluster_id": cluster_id,
        "clusters": clusters,
        "active_cluster": active_cluster.map(|id| id.0),
    })
}

fn cluster_state(state: ClusterState) -> Value {
    let ClusterState {
        info,
        mode,
        base_sleep_duration,
        num_buckets,
        bucket_idx,
        bucket,
        last_bucket,
        probe_bytes_sent,
        start_time,
        is_complete,
    } = state;
    let mode = match mode {
        ProbeClusterMode::Uniform => "uniform",
        ProbeClusterMode::LinearChirp => "linear_chirp",
    };
    let pair = |bucket: Bucket| {
        json!([
            bucket.expected_elapsed_duration,
            bucket.expected_probe_bytes_sent
        ])
    };
    json!({
        "info": cluster_value(info),
        "mode": mode,
        "base_sleep_duration": base_sleep_duration,
        "num_buckets": num_buckets,
        "bucket_idx": bucket_idx,
        "bucket": pair(bucket),
        "last_bucket": pair(last_bucket),
        "probe_bytes_sent": probe_bytes_sent,
        "start_time": start_time,
        "is_complete": is_complete,
    })
}

#[test]
fn prober() {
    run_part(
        "prober",
        &[
            ("all_sent", 2),
            ("chirp", 3),
            ("goals", 24),
            ("half_sent", 1),
            ("nothing_sent", 1),
            ("queued", 2),
            ("random", 4),
            ("reset", 3),
        ],
        |init| {
            keys(init, &["now"]);
            ProberRun {
                now: int(&init["now"]),
                prober: Prober::new(),
                woken: Prober::new(),
            }
        },
        |run, step| {
            // the output after `calls`, which come first but hold what this call caused too
            let output = match (step.name, step.inputs) {
                ("advance_to", [now]) => {
                    let now = int(now);
                    assert!(now >= run.now, "the time goes back");
                    run.now = now;
                    None
                }
                ("add_cluster", [name, pcg]) => {
                    let (mode, pcg) = (mode(name), goal(pcg));
                    let info = run.both(|prober, now| prober.add_cluster(mode, pcg, now));
                    Some(cluster_value(info))
                }
                ("probes_sent", [bytes]) => {
                    let bytes = int(bytes);
                    run.both(|prober, now| prober.probes_sent(bytes, now));
                    None
                }
                ("cluster_done", [info]) => {
                    let info = cluster(info);
                    run.both(|prober, now| prober.cluster_done(&info, now));
                    None
                }
                ("reset", [info]) => {
                    let info = cluster(info);
                    run.both(|prober, now| prober.reset(&info, now));
                    None
                }
                ("is_running", []) => Some(json!(run.both(|prober, now| prober.is_running(now)))),
                ("get_active_cluster_id", []) => {
                    let id = run.both(|prober, now| prober.get_active_cluster_id(now));
                    Some(json!(id.0))
                }
                _ => unknown(step),
            };
            let mut outputs = vec![run.heard()];
            outputs.extend(output);
            outputs
        },
        |run| {
            let state = run.prober.debug_state();
            assert_eq!(state, run.woken.debug_state());
            prober_state(state)
        },
    );
}
