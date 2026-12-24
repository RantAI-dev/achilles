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

use std::path::PathBuf;

use achilles_sfu::ccutils::probe_regulator::{
    ProbeRegulator, ProbeRegulatorConfig, ProbeRegulatorState,
};
use achilles_sfu::ccutils::prober::{
    ProbeClusterId, ProbeClusterMode, Prober, ProberCall, ProberEvent,
};
use achilles_sfu::pacer::probe_observer::{ProbeObserver, ProbeObserverState};
use common::cluster::{cluster, cluster_value, goal, id, signal};
use common::prober::prober_state;
use common::replay::{self, unknown};
use common::values::{flag, int, keys, time};
use common::{Step, float};
use serde_json::{Value, json};

fn cases_root() -> PathBuf {
    std::env::var_os(common::CASES_ENV).map_or_else(common::fixtures_dir, PathBuf::from)
}

/// As the shared one, but a case root without this part is no failure.
fn run_part<T>(
    part: &str,
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&T) -> Value,
) {
    let root = cases_root();
    assert!(root.is_dir(), "no case folder {}", root.display());
    if !root.join(part).exists() {
        println!(
            "parity {part}: skipped, no folder {}",
            root.join(part).display()
        );
        return;
    }
    replay::run_part(part, new, call, dump);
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

#[test]
fn proberegulator() {
    run_part(
        "proberegulator",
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

#[test]
fn prober() {
    run_part(
        "prober",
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
