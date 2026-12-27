//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{
    DEFAULT_PROBE_CONTROLLER_CONFIG, ProbeController, ProbeControllerConfig, ProbeControllerPhase,
};
use crate::ccutils::probe_regulator::ProbeRegulatorConfig;
use crate::ccutils::probe_signal::ProbeSignal;
use crate::ccutils::prober::{
    PROBE_CLUSTER_INFO_INVALID, ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo,
    ProbeClusterResult,
};

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;
const MBIT: i64 = 1_000_000;

/// Five round trips of the default 70 ms.
const SETTLE: i64 = 350 * MS;

fn controller() -> ProbeController {
    ProbeController::new(ProbeControllerConfig::default(), 0)
}

fn cluster(id: u32) -> ProbeClusterInfo {
    ProbeClusterInfo {
        id: ProbeClusterId(id),
        created_at: Some(5),
        goal: ProbeClusterGoal {
            available_bandwidth_bps: MBIT,
            expected_usage_bps: MBIT,
            desired_bps: 2 * MBIT,
            duration: 200 * MS,
            desired_bytes: 50_000,
        },
        result: ProbeClusterResult::default(),
    }
}

fn done(id: u32) -> ProbeClusterInfo {
    ProbeClusterInfo {
        result: ProbeClusterResult {
            start_time: Some(10),
            end_time: Some(20),
            packets_probe: 3,
            bytes_probe: 825,
            is_completed: true,
            ..ProbeClusterResult::default()
        },
        ..cluster(id)
    }
}

/// The phase and when it began.
fn phase(controller: &ProbeController) -> (ProbeControllerPhase, i64) {
    let state = controller.debug_state();
    (state.state, state.state_switched_at)
}

/// Whether the hangover that starts at 0 is over at `at`.
fn is_settled(config: ProbeControllerConfig, rtt: Option<f64>, at: i64) -> bool {
    let mut controller = ProbeController::new(config, 0);
    if let Some(rtt) = rtt {
        controller.update_rtt(0.0);
        // takes the smoothing of the 0.07 back out
        controller.update_rtt(2.0 * rtt - 0.07);
    }
    controller.probe_cluster_starting(cluster(1), 0);
    controller.probe_cluster_done(done(1), 0);
    controller.maybe_finalize_probe(at).is_some()
}

#[test]
fn the_defaults_are_those_of_livekit() {
    let config = ProbeControllerConfig {
        probe_regulator: ProbeRegulatorConfig::default(),
        settle_wait_num_rtt: 5,
        settle_wait_min: 250 * MS,
        settle_wait_max: 5 * SECOND,
    };
    assert_eq!(ProbeControllerConfig::default(), config);
    assert_eq!(DEFAULT_PROBE_CONTROLLER_CONFIG, config);
}

#[test]
fn without_a_probe_it_waits_for_the_regulator() {
    let mut controller = ProbeController::new(ProbeControllerConfig::default(), 7);
    assert_eq!(phase(&controller), (ProbeControllerPhase::None, 7));
    assert_eq!(controller.debug_state().pci, PROBE_CLUSTER_INFO_INVALID);
    assert!(!controller.is_in_probe());
    assert!(!controller.can_probe(7));
    assert!(controller.can_probe(8));
    assert_eq!(controller.probe_duration(), 200 * MS);
    assert!(!controller.probe_cluster_is_goal_reached(i64::MAX));
    assert_eq!(controller.maybe_finalize_probe(SECOND), None);
    assert_eq!(phase(&controller), (ProbeControllerPhase::None, 7));
}

#[test]
fn a_probe_goes_through_probing_and_hangover() {
    let mut controller = controller();
    controller.probe_cluster_starting(cluster(1), SECOND);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Probing, SECOND));
    assert!(controller.is_in_probe());
    assert!(!controller.can_probe(100 * SECOND));
    // probing has no time limit of its own
    assert_eq!(controller.maybe_finalize_probe(100 * SECOND), None);

    let end = 2 * SECOND;
    controller.probe_cluster_done(done(1), end);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Hangover, end));
    assert!(controller.is_in_probe());
    assert!(!controller.can_probe(100 * SECOND));
    assert_eq!(controller.maybe_finalize_probe(end + SETTLE - 1), None);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Hangover, end));

    assert_eq!(controller.maybe_finalize_probe(end + SETTLE), Some(done(1)));
    assert_eq!(
        phase(&controller),
        (ProbeControllerPhase::None, end + SETTLE)
    );
    assert!(!controller.is_in_probe());
    assert!(controller.can_probe(end + SETTLE));
    // only once
    assert_eq!(controller.maybe_finalize_probe(100 * SECOND), None);
    assert_eq!(controller.counters().start_in_unexpected_state, 0);
}

#[test]
fn only_the_result_is_taken_from_the_end_of_the_cluster() {
    let mut controller = controller();
    controller.probe_cluster_starting(cluster(1), 0);
    let mut end = done(1);
    end.created_at = None;
    end.goal.desired_bps = 1;
    controller.probe_cluster_done(end, 1);
    assert_eq!(controller.debug_state().pci, done(1));
}

#[test]
fn the_end_of_another_cluster_changes_nothing() {
    let mut controller = controller();
    controller.probe_cluster_starting(cluster(2), 0);
    let before = controller.debug_state();
    controller.probe_cluster_done(done(1), 1);
    controller.probe_cluster_done(PROBE_CLUSTER_INFO_INVALID, 1);
    assert_eq!(controller.debug_state(), before);
}

#[test]
fn a_second_end_of_the_same_cluster_depends_on_the_state() {
    let mut controller = controller();
    controller.probe_cluster_starting(cluster(1), 0);
    controller.probe_cluster_done(done(1), 1);
    // in the hangover the wait goes on
    controller.probe_cluster_done(done(1), 2);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Hangover, 1));
    assert!(controller.maybe_finalize_probe(1 + SETTLE).is_some());
    // after it, a new hangover starts, as in Go
    controller.probe_cluster_done(done(1), SECOND);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Hangover, SECOND));
}

#[test]
fn a_start_during_a_probe_takes_over_and_is_counted() {
    let mut controller = controller();
    controller.probe_cluster_starting(cluster(1), 1);
    controller.probe_cluster_starting(cluster(2), 2);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Probing, 1));
    assert_eq!(controller.debug_state().pci, cluster(2));
    assert_eq!(controller.counters().start_in_unexpected_state, 1);

    controller.probe_cluster_done(done(2), 3);
    controller.probe_cluster_starting(cluster(3), 4);
    assert_eq!(phase(&controller), (ProbeControllerPhase::Probing, 4));
    assert_eq!(controller.counters().start_in_unexpected_state, 2);
}

#[test]
fn only_an_estimate_above_the_goal_reaches_it() {
    let mut controller = controller();
    controller.probe_cluster_starting(cluster(1), 0);
    assert!(!controller.probe_cluster_is_goal_reached(2 * MBIT));
    assert!(controller.probe_cluster_is_goal_reached(2 * MBIT + 1));
}

#[test]
fn the_wait_is_five_round_trips_between_its_limits() {
    let config = ProbeControllerConfig::default();
    for (rtt, wait) in [
        (None, SETTLE),
        (Some(0.001), 250 * MS),
        (Some(0.1), 500 * MS),
        (Some(3.0), 5 * SECOND),
        (Some(-1.0), 250 * MS),
    ] {
        assert!(!is_settled(config, rtt, wait - 1), "{rtt:?}");
        assert!(is_settled(config, rtt, wait), "{rtt:?}");
    }
}

#[test]
fn a_wait_that_does_not_fit_is_the_shortest_one() {
    // Go's conversion on amd64 gives the lowest number for each of these
    let config = ProbeControllerConfig::default();
    for rtt in [1e10, f64::INFINITY, f64::NAN] {
        assert!(!is_settled(config, Some(rtt), 250 * MS - 1), "{rtt}");
        assert!(is_settled(config, Some(rtt), 250 * MS), "{rtt}");
    }
}

#[test]
fn the_upper_limit_wins_over_the_lower_one() {
    let config = ProbeControllerConfig {
        settle_wait_min: 2 * SECOND,
        settle_wait_max: SECOND,
        ..ProbeControllerConfig::default()
    };
    assert!(!is_settled(config, None, SECOND - 1));
    assert!(is_settled(config, None, SECOND));
}

#[test]
fn a_signal_goes_to_the_regulator() {
    let mut controller = controller();
    controller.probe_signal(ProbeSignal::NotCongesting, Some(5), 9);
    assert_eq!(controller.probe_duration(), 300 * MS);
    assert!(!controller.can_probe(3 * SECOND + 5));
    assert!(controller.can_probe(3 * SECOND + 6));

    controller.probe_signal(ProbeSignal::Congesting, None, 9);
    assert_eq!(controller.probe_duration(), 200 * MS);
    assert!(!controller.can_probe(4_500 * MS + 9));
    assert!(controller.can_probe(4_500 * MS + 10));
}

#[test]
fn the_round_trip_time_is_smoothed() {
    let mut controller = controller();
    assert_eq!(controller.get_rtt(), 0.07);
    controller.update_rtt(0.09);
    assert_eq!(controller.get_rtt(), 0.5 * 0.09 + 0.5 * 0.07);
    controller.update_rtt(0.0);
    assert_eq!(controller.get_rtt(), 0.07);
}
