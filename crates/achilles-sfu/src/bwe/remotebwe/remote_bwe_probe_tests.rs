//! Probes of the estimator. LiveKit has no tests for this file. Each value here follows from reading
//! the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::channel_observer::{
    DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE, DEFAULT_CHANNEL_OBSERVER_CONFIG_PROBE,
};
use super::probe_controller::ProbeControllerPhase;
use super::{CongestionState, CongestionStateChange, RemoteBwe, RemoteBweConfig};
use crate::ccutils::probe_signal::ProbeSignal;
use crate::ccutils::prober::{ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo};

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;
const MBIT: i64 = 1_000_000;

/// Five round trips of the default 70 ms.
const SETTLE: i64 = 350 * MS;
/// When the probe of these tests starts and ends.
const START: i64 = 10 * SECOND;
const END: i64 = 12 * SECOND;

/// Wants 2 Mbit/s, on top of 1 Mbit/s.
fn cluster() -> ProbeClusterInfo {
    ProbeClusterInfo {
        id: ProbeClusterId(1),
        created_at: Some(START - 1),
        goal: ProbeClusterGoal {
            available_bandwidth_bps: MBIT,
            expected_usage_bps: MBIT,
            desired_bps: 2 * MBIT,
            duration: 200 * MS,
            desired_bytes: 50_000,
        },
        ..ProbeClusterInfo::default()
    }
}

fn probing() -> RemoteBwe {
    let mut bwe = RemoteBwe::new(RemoteBweConfig::default(), 0);
    bwe.probe_cluster_starting(cluster(), START);
    bwe
}

/// Without packets, so no loss.
fn estimate(bwe: &mut RemoteBwe, bps: i64, now: i64) -> Option<CongestionStateChange> {
    bwe.handle_remb(bps, MBIT, 0, 0, now)
}

/// Three falling estimates, which are enough in a probe.
fn congested() -> RemoteBwe {
    let mut bwe = probing();
    assert_eq!(estimate(&mut bwe, 900_000, START + 1), None);
    assert_eq!(estimate(&mut bwe, 800_000, START + 2), None);
    assert_eq!(
        estimate(&mut bwe, 700_000, START + 3),
        Some(CongestionStateChange {
            from: CongestionState::None,
            to: CongestionState::Congested,
            // from before the probe, although the estimate is below what is expected
            estimated_available_channel_capacity: 100_000_000,
        })
    );
    bwe
}

fn phase(bwe: &RemoteBwe) -> ProbeControllerPhase {
    bwe.debug_state().probe_controller.state
}

#[test]
fn a_start_takes_the_expected_usage_and_a_new_observer() {
    let mut bwe = RemoteBwe::new(RemoteBweConfig::default(), 0);
    assert!(!bwe.can_probe(0));
    assert!(bwe.can_probe(1));
    assert_eq!(bwe.probe_duration(), 200 * MS);
    assert_eq!(bwe.handle_remb(500_000, 5, 10, 1, 1), None);

    bwe.probe_cluster_starting(cluster(), START);
    assert!(!bwe.can_probe(100 * SECOND));
    let state = bwe.debug_state();
    assert_eq!(state.last_received_estimate, 500_000);
    assert_eq!(state.last_expected_bandwidth_usage, MBIT);
    assert_eq!(state.probe_controller.state, ProbeControllerPhase::Probing);
    let observer = state.channel_observer;
    assert_eq!(observer.config, DEFAULT_CHANNEL_OBSERVER_CONFIG_PROBE);
    assert_eq!(observer.estimate_trend.start_time, START);
    assert_eq!(observer.estimate_trend.num_samples, 0);
    assert_eq!(observer.nack_tracker.window_start_time, None);
}

#[test]
fn no_probe_starts_in_congestion() {
    let mut bwe = RemoteBwe::new(RemoteBweConfig::default(), 0);
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 100, 50, 0), None);
    assert!(bwe.can_probe(2 * SECOND));
    assert!(bwe.handle_remb(MBIT, MBIT, 0, 0, 2 * SECOND + 1).is_some());
    assert!(!bwe.can_probe(2 * SECOND + 1));
}

#[test]
fn a_probe_reaches_its_goal_and_raises_the_capacity() {
    let config = RemoteBweConfig::default();
    let mut bwe = RemoteBwe::new(config, 0);
    // Congested first, so the capacity is one a probe can raise: 50 % loss give 800 000
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 100, 50, 0), None);
    assert!(bwe.handle_remb(MBIT, MBIT, 0, 0, 2 * SECOND + 1).is_some());
    assert!(bwe.handle_remb(MBIT, MBIT, 0, 0, 3 * SECOND + 1).is_some());
    assert_eq!(bwe.congestion_state(), CongestionState::None);
    assert_eq!(bwe.committed_channel_capacity(), 800_000);

    bwe.probe_cluster_starting(cluster(), START);
    assert_eq!(estimate(&mut bwe, 2 * MBIT + 1, START + 1), None);
    assert_eq!(estimate(&mut bwe, 2 * MBIT + 1, START + 2), None);
    // above the goal, but only two of three samples
    assert!(!bwe.probe_cluster_is_goal_reached());
    assert_eq!(estimate(&mut bwe, 2 * MBIT + 1, START + 3), None);
    assert!(bwe.probe_cluster_is_goal_reached());

    bwe.probe_cluster_done(cluster(), END);
    // the hangover is still part of the probe
    assert!(bwe.probe_cluster_is_goal_reached());
    assert_eq!(bwe.probe_cluster_finalize(END + SETTLE - 1), None);
    assert_eq!(bwe.committed_channel_capacity(), 800_000);
    assert_eq!(
        bwe.probe_cluster_finalize(END + SETTLE),
        Some((ProbeSignal::NotCongesting, 2 * MBIT + 1))
    );
    assert_eq!(bwe.committed_channel_capacity(), 2 * MBIT + 1);
    assert!(!bwe.probe_cluster_is_goal_reached());

    let state = bwe.debug_state();
    assert_eq!(state.probe_controller.state, ProbeControllerPhase::None);
    assert_eq!(
        state.channel_observer.config,
        DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE
    );
    assert_eq!(
        state.channel_observer.estimate_trend.start_time,
        END + SETTLE
    );
    // a longer probe, 3 s after the cluster was made and not after its end
    assert_eq!(bwe.probe_duration(), 300 * MS);
    assert!(!bwe.can_probe(START - 1 + 3 * SECOND));
    assert!(bwe.can_probe(START + 3 * SECOND));
}

#[test]
fn an_estimate_at_the_goal_does_not_reach_it() {
    let mut bwe = probing();
    for i in 1..=3 {
        assert_eq!(estimate(&mut bwe, 2 * MBIT, START + i), None);
    }
    assert!(!bwe.probe_cluster_is_goal_reached());
    // the capacity never falls through a good probe
    bwe.probe_cluster_done(cluster(), END);
    assert_eq!(
        bwe.probe_cluster_finalize(END + SETTLE),
        Some((ProbeSignal::NotCongesting, 100_000_000))
    );
}

#[test]
fn congestion_in_a_probe_freezes_the_observer_until_its_end() {
    let mut bwe = congested();
    let observer = bwe.debug_state().channel_observer;
    // both only remember the two numbers
    for (now, bps) in [(START + 4, 5 * MBIT), (END + 1, 6 * MBIT)] {
        if now > END {
            bwe.probe_cluster_done(cluster(), END);
            assert_eq!(phase(&bwe), ProbeControllerPhase::Hangover);
        }
        assert_eq!(bwe.handle_remb(bps, 7, 100, 100, now), None);
        let state = bwe.debug_state();
        assert_eq!(state.last_received_estimate, bps);
        assert_eq!(state.last_expected_bandwidth_usage, 7);
        assert_eq!(state.channel_observer, observer);
        assert_eq!(state.congestion_state, CongestionState::Congested);
    }
    assert!(!bwe.probe_cluster_is_goal_reached());
}

#[test]
fn a_congested_probe_ends_without_telling_the_listener() {
    let mut bwe = congested();
    bwe.probe_cluster_done(cluster(), END);
    assert_eq!(bwe.probe_cluster_finalize(END + SETTLE - 1), None);
    assert_eq!(bwe.congestion_state(), CongestionState::Congested);
    assert_eq!(
        bwe.probe_cluster_finalize(END + SETTLE),
        Some((ProbeSignal::Congesting, 100_000_000))
    );
    let state = bwe.debug_state();
    assert_eq!(state.congestion_state, CongestionState::None);
    // as in Go, still the time at which the probe congested
    assert_eq!(state.congestion_state_switched_at, START + 3);
    // the shortest probe, 4.5 s after the cluster was made
    assert_eq!(bwe.probe_duration(), 200 * MS);
    assert!(!bwe.can_probe(START - 1 + 4_500 * MS));
    assert!(bwe.can_probe(START + 4_500 * MS));
}

#[test]
fn losses_congest_a_probe_after_its_shorter_window() {
    // 5 % is above the limit of a probe, 4 % is not
    for (repeated_nacks, congested) in [(5, true), (4, false)] {
        let mut bwe = probing();
        let first = START + 1;
        assert_eq!(
            bwe.handle_remb(MBIT, MBIT, 100, repeated_nacks, first),
            None
        );
        assert_eq!(bwe.handle_remb(MBIT, MBIT, 0, 0, first + 500 * MS), None);
        let change = bwe.handle_remb(MBIT, MBIT, 0, 0, first + 500 * MS + 1);
        assert_eq!(change.is_some(), congested);
        assert_eq!(bwe.committed_channel_capacity(), 100_000_000);
    }
}

#[test]
fn a_probe_that_starts_in_congestion_never_looks_at_an_estimate() {
    let mut bwe = RemoteBwe::new(RemoteBweConfig::default(), 0);
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 100, 50, 0), None);
    assert!(bwe.handle_remb(MBIT, MBIT, 0, 0, 2 * SECOND + 1).is_some());

    bwe.probe_cluster_starting(cluster(), START);
    assert_eq!(bwe.congestion_state(), CongestionState::Congested);
    assert_eq!(estimate(&mut bwe, 3 * MBIT, START + 1), None);
    let trend = bwe.debug_state().channel_observer.estimate_trend;
    assert_eq!(trend.num_samples, 0);

    bwe.probe_cluster_done(cluster(), END);
    assert_eq!(
        bwe.probe_cluster_finalize(END + SETTLE),
        Some((ProbeSignal::Congesting, 800_000))
    );
}

#[test]
fn a_probe_with_too_few_estimates_says_nothing() {
    let mut bwe = probing();
    assert_eq!(estimate(&mut bwe, 3 * MBIT, START + 1), None);
    assert_eq!(estimate(&mut bwe, 3 * MBIT, START + 2), None);
    // stopped early, at once after its start
    bwe.probe_cluster_done(cluster(), START + 3);
    assert_eq!(
        bwe.probe_cluster_finalize(START + 3 + SETTLE),
        Some((ProbeSignal::Inconclusive, 100_000_000))
    );
    // which counts as a good one for the next probe
    assert_eq!(bwe.probe_duration(), 300 * MS);
}

#[test]
fn a_probe_is_not_finalized_before_it_is_done() {
    let mut bwe = probing();
    let before = bwe.debug_state();
    assert_eq!(bwe.probe_cluster_finalize(100 * SECOND), None);
    // the end of another cluster is not its end
    let mut other = cluster();
    other.id = ProbeClusterId(2);
    bwe.probe_cluster_done(other, END);
    assert_eq!(bwe.probe_cluster_finalize(100 * SECOND), None);
    assert_eq!(bwe.debug_state(), before);
}

#[test]
fn the_round_trip_time_moves_the_end_of_the_probe() {
    let mut bwe = probing();
    // 0.5 * 0.13 + 0.5 * 0.07 = 0.1
    bwe.update_rtt(0.13);
    bwe.probe_cluster_done(cluster(), END);
    assert_eq!(bwe.probe_cluster_finalize(END + 500 * MS - 1), None);
    assert!(bwe.probe_cluster_finalize(END + 500 * MS).is_some());
}

#[test]
fn a_reset_ends_a_probe() {
    let mut bwe = congested();
    bwe.probe_cluster_starting(cluster(), START + 4);
    assert_eq!(bwe.probe_counters().start_in_unexpected_state, 1);
    bwe.reset(END);
    assert_eq!(
        bwe.debug_state(),
        RemoteBwe::new(RemoteBweConfig::default(), END).debug_state()
    );
    assert_eq!(bwe.probe_cluster_finalize(100 * SECOND), None);
}
