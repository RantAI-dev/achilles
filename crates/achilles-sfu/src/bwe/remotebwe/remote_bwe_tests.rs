//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::channel_observer::DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE;
use super::{BweType, CongestionState, CongestionStateChange, RemoteBwe, RemoteBweConfig};
use crate::ccutils::go_convert::go_int64;

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;
const MBIT: i64 = 1_000_000;

/// The limits of the NACK window without a probe.
const WINDOW_MIN: i64 = 2 * SECOND;
const WINDOW_MAX: i64 = 3 * SECOND;

fn estimator() -> RemoteBwe {
    RemoteBwe::new(RemoteBweConfig::default(), 0)
}

fn change(
    from: CongestionState,
    to: CongestionState,
    capacity: i64,
) -> Option<CongestionStateChange> {
    Some(CongestionStateChange {
        from,
        to,
        estimated_available_channel_capacity: capacity,
    })
}

/// Congested by losses: half of 100 packets asked for again, for one tick longer than the window's
/// minimum.
fn congested_by_loss() -> RemoteBwe {
    let mut bwe = estimator();
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 100, 50, 0), None);
    assert_eq!(
        bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MIN + 1),
        change(CongestionState::None, CongestionState::Congested, 800_000)
    );
    bwe
}

#[test]
fn it_starts_without_congestion() {
    let bwe = RemoteBwe::new(RemoteBweConfig::default(), 9);
    assert_eq!(bwe.bwe_type(), BweType::Remote);
    assert_eq!(bwe.congestion_state(), CongestionState::None);
    assert_eq!(bwe.committed_channel_capacity(), 100_000_000);
    let state = bwe.debug_state();
    assert_eq!(state.config, RemoteBweConfig::default());
    assert_eq!(state.congestion_state_switched_at, 9);
    assert_eq!(state.rtt, 0.07);
    assert_eq!(
        state.channel_observer.config,
        DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE
    );
}

#[test]
fn losses_congest_after_the_window_minimum() {
    let mut bwe = estimator();
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 100, 50, 0), None);
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MIN), None);
    assert_eq!(bwe.congestion_state(), CongestionState::None);
    assert_eq!(
        bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MIN + 1),
        change(CongestionState::None, CongestionState::Congested, 800_000)
    );
    assert_eq!(bwe.congestion_state(), CongestionState::Congested);
    assert_eq!(bwe.committed_channel_capacity(), 800_000);
    assert_eq!(
        bwe.debug_state().congestion_state_switched_at,
        WINDOW_MIN + 1
    );
}

#[test]
fn a_new_capacity_in_congestion_is_told_again() {
    let mut bwe = congested_by_loss();
    // the same capacity is not
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MIN + 2), None);
    assert_eq!(
        bwe.debug_state().congestion_state_switched_at,
        WINDOW_MIN + 1
    );
    assert_eq!(
        bwe.handle_remb(MBIT, MBIT, 0, 50, WINDOW_MIN + 3),
        change(
            CongestionState::Congested,
            CongestionState::Congested,
            600_000
        )
    );
    assert_eq!(
        bwe.debug_state().congestion_state_switched_at,
        WINDOW_MIN + 3
    );
}

#[test]
fn congestion_ends_when_the_loss_window_is_past_its_maximum() {
    let mut bwe = congested_by_loss();
    assert_eq!(bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MAX), None);
    assert_eq!(bwe.congestion_state(), CongestionState::Congested);
    // the capacity stays what it was
    assert_eq!(
        bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MAX + 1),
        change(CongestionState::Congested, CongestionState::None, 800_000)
    );
    assert_eq!(bwe.committed_channel_capacity(), 800_000);
}

#[test]
fn a_falling_estimate_congests_after_the_longest_wait() {
    for (last_at, congested) in [(5 * SECOND, false), (5 * SECOND + 1, true)] {
        let mut bwe = estimator();
        for i in 0..7 {
            let estimate = 900_000 - i * 10_000;
            assert_eq!(bwe.handle_remb(estimate, MBIT, 50, 0, i * 700 * MS), None);
        }
        let expected = change(CongestionState::None, CongestionState::Congested, 830_000);
        assert_eq!(
            bwe.handle_remb(830_000, MBIT, 50, 0, last_at),
            expected.filter(|_| congested)
        );
    }
}

#[test]
fn a_capacity_above_the_share_of_the_expected_usage_is_not_committed() {
    // 95 % of a megabit is the limit. Losses of 10 % give 960 000, of 12.5 % exactly 950 000.
    for (packets, repeated_nacks, committed) in [(100, 10, false), (80, 10, true)] {
        let mut bwe = estimator();
        assert_eq!(
            bwe.handle_remb(MBIT, MBIT, packets, repeated_nacks, 0),
            None
        );
        let expected = change(CongestionState::None, CongestionState::Congested, 950_000);
        assert_eq!(
            bwe.handle_remb(MBIT, MBIT, 0, 0, WINDOW_MIN + 1),
            expected.filter(|_| committed)
        );
    }
}

#[test]
fn a_lower_estimate_wins_over_the_capacity_from_losses() {
    let mut bwe = estimator();
    assert_eq!(bwe.handle_remb(500_000, MBIT, 100, 50, 0), None);
    assert_eq!(
        bwe.handle_remb(500_000, MBIT, 0, 0, WINDOW_MIN + 1),
        change(CongestionState::None, CongestionState::Congested, 500_000)
    );
}

#[test]
fn a_reset_starts_over_and_tells_nothing() {
    let mut bwe = congested_by_loss();
    bwe.update_rtt(0.5);
    let at = 10 * SECOND;
    bwe.reset(at);
    assert_eq!(
        bwe.debug_state(),
        RemoteBwe::new(RemoteBweConfig::default(), at).debug_state()
    );
}

#[test]
fn the_round_trip_time_is_smoothed() {
    let mut bwe = estimator();
    bwe.update_rtt(0.09);
    assert_eq!(bwe.debug_state().rtt, 0.5 * 0.09 + 0.5 * 0.07);
    bwe.update_rtt(0.0);
    assert_eq!(bwe.debug_state().rtt, 0.07);
    // a stored 0 is replaced, not smoothed
    bwe.update_rtt(-0.07);
    assert_eq!(bwe.debug_state().rtt, 0.0);
    bwe.update_rtt(0.3);
    assert_eq!(bwe.debug_state().rtt, 0.3);
}

#[test]
fn inputs_at_their_limits() {
    // (estimate, expected usage, committed capacity)
    let cases = [
        (i64::MAX, i64::MAX, 7_378_697_629_483_821_056),
        (0, i64::MAX, 0),
        (1, 1, 0),
        (0, 0, 0),
        (-5, 0, -5),
        (i64::MIN, 1, i64::MIN),
        (i64::MAX, i64::MIN, 0),
    ];
    // the counts are the highest that give a ratio of exactly one half
    for (estimate, usage, capacity) in cases {
        let mut bwe = estimator();
        assert_eq!(
            bwe.handle_remb(estimate, usage, u32::MAX - 1, u32::MAX / 2, 0),
            None
        );
        let expected = change(CongestionState::None, CongestionState::Congested, capacity);
        // a negative usage makes the capacity from losses higher than the limit
        assert_eq!(
            bwe.handle_remb(estimate, usage, 0, 0, WINDOW_MIN + 1),
            expected.filter(|_| usage >= 0),
            "{estimate} {usage}"
        );
    }
}

#[test]
fn a_float_becomes_an_integer_as_in_go_on_amd64() {
    let two_to_63 = 9_223_372_036_854_775_808.0;
    for (value, whole) in [
        (1.9, 1),
        (-1.9, -1),
        (-0.0, 0),
        (9_223_372_036_854_774_784.0, 9_223_372_036_854_774_784),
        (-two_to_63, i64::MIN),
        (two_to_63, i64::MIN),
        (f64::INFINITY, i64::MIN),
        (f64::NEG_INFINITY, i64::MIN),
        (f64::NAN, i64::MIN),
    ] {
        assert_eq!(go_int64(value), whole, "{value}");
    }
}
