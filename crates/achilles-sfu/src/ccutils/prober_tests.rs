//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::unwrap_used,
    reason = "tests"
)]

use super::{
    PROBE_CLUSTER_ID_INVALID, PROBE_CLUSTER_INFO_INVALID, ProbeClusterGoal, ProbeClusterId,
    ProbeClusterInfo, ProbeClusterMode, ProbeClusterResult, Prober, ProberCall, ProberEvent,
};
use crate::ccutils::prober_cluster::{BYTES_PER_PROBE, Bucket, Cluster, SLEEP_DURATION_MIN};
use crate::packet::MonoNanos;

const MS: i64 = 1_000_000;

/// 800 kbit/s of probes for 100 ms. That is 6 buckets of 16,666,666 ns, because `:464` rounds an
/// exact 5 plus a half up, and 7 intervals of 1,430 bytes, for the same reason.
const GOAL: ProbeClusterGoal = goal(1_000_000, 1_800_000, 100 * MS);

const fn goal(expected_usage_bps: i64, desired_bps: i64, duration: i64) -> ProbeClusterGoal {
    ProbeClusterGoal {
        available_bandwidth_bps: 1_200_000,
        expected_usage_bps,
        desired_bps,
        duration,
        desired_bytes: 0,
    }
}

fn switch(at: MonoNanos, info: ProbeClusterInfo) -> ProberEvent {
    let call = ProberCall::ProbeClusterSwitch(info);
    ProberEvent { at, call }
}

fn send(at: MonoNanos, bytes: i64) -> ProberEvent {
    let call = ProberCall::SendProbe(bytes);
    ProberEvent { at, call }
}

/// Wakes the prober whenever it asks, up to and including `until`, and answers each request with a
/// share of its bytes. Returns the requests as milliseconds and bytes.
fn play(prober: &mut Prober, until: MonoNanos, share: fn(i64) -> i64) -> Vec<(i64, i64)> {
    let mut sent = Vec::new();
    while let Some(at) = prober.next_wake_up().filter(|at| *at <= until) {
        for event in prober.process(at) {
            assert_eq!(event.at, at);
            if let ProberCall::SendProbe(bytes) = event.call {
                assert_eq!(at % MS, 0);
                sent.push((at / MS, bytes));
                prober.probes_sent(share(bytes), at);
            }
        }
    }
    sent
}

fn played(mode: ProbeClusterMode, share: fn(i64) -> i64) -> (Vec<(i64, i64)>, i64) {
    let mut prober = Prober::new();
    prober.add_cluster(mode, GOAL, 0);
    let sent = play(&mut prober, 130 * MS, share);
    let cluster = prober.debug_state().clusters[0];
    assert_eq!(cluster.bucket_idx, cluster.num_buckets - 1);
    assert_eq!(cluster.bucket, cluster.last_bucket);
    (sent, cluster.probe_bytes_sent)
}

#[test]
fn an_empty_prober_does_nothing() {
    let mut prober = Prober::new();
    prober.probes_sent(1_100, 1);
    prober.cluster_done(&PROBE_CLUSTER_INFO_INVALID, 2);
    prober.reset(&PROBE_CLUSTER_INFO_INVALID, 3);
    assert!(!prober.is_running(4));
    assert_eq!(prober.get_active_cluster_id(4), PROBE_CLUSTER_ID_INVALID);
    assert_eq!(prober.next_wake_up(), None);
    assert_eq!(prober.process(1_000 * MS), []);
    let state = prober.debug_state();
    assert_eq!((state.cluster_id, state.active_cluster), (0, None));
    assert_eq!(state.clusters, []);
}

#[test]
fn the_default_information_is_the_invalid_one() {
    assert_eq!(ProbeClusterInfo::default(), PROBE_CLUSTER_INFO_INVALID);
}

#[test]
fn the_first_cluster_starts_at_once() {
    let mut prober = Prober::new();
    let wanted = ProbeClusterGoal {
        desired_bytes: 77, // the prober does not read it
        ..GOAL
    };
    let info = prober.add_cluster(ProbeClusterMode::Uniform, wanted, 5);
    let expected = ProbeClusterInfo {
        id: ProbeClusterId(1),
        created_at: Some(5),
        goal: ProbeClusterGoal {
            desired_bytes: 22_501,
            ..GOAL
        },
        result: ProbeClusterResult::default(),
    };
    assert_eq!(info, expected);

    assert_eq!(prober.next_wake_up(), Some(5));
    assert_eq!(prober.process(5), [switch(5, info), send(5, 1_100)]);
    assert_eq!(prober.next_wake_up(), Some(5 + 10 * MS));
    assert!(prober.is_running(5));
    assert_eq!(prober.get_active_cluster_id(5), ProbeClusterId(1));
    assert_eq!(prober.process(5), []);

    let state = prober.debug_state();
    assert_eq!(state.active_cluster, Some(ProbeClusterId(1)));
    let cluster = state.clusters[0];
    assert_eq!(cluster.base_sleep_duration, 16_666_666);
    assert_eq!((cluster.num_buckets, cluster.bucket_idx), (6, 0));
    assert_eq!(cluster.start_time, Some(5));
    assert!(!cluster.is_complete);
}

#[test]
fn a_uniform_cluster_to_its_end() {
    // a bucket ends every 16.7 ms, so the wake-ups at 30, 60 and 80 ms have nothing to do
    let (sent, total) = played(ProbeClusterMode::Uniform, |bytes| bytes);
    let mut expected = vec![(0, 1_100), (20, 1_760), (40, 1_430), (50, 1_430)];
    expected.extend([(70, 1_430), (90, 1_430)]);
    // after the last bucket every wake-up sends the minimum
    expected.extend([(100, 1_100), (110, 1_100), (120, 1_100), (130, 1_100)]);
    assert_eq!((sent, total), (expected, 8_580 + 4 * 1_100));
}

#[test]
fn a_uniform_cluster_catches_up_when_half_is_sent() {
    let (sent, _) = played(ProbeClusterMode::Uniform, |bytes| bytes / 2);
    let mut expected = vec![(0, 1_100), (20, 2_310), (40, 2_585), (50, 2_723)];
    expected.extend([(70, 2_792), (90, 2_826), (100, 1_413)]);
    expected.extend([(110, 1_100), (120, 1_100), (130, 1_100)]);
    assert_eq!(sent, expected);
}

#[test]
fn a_uniform_cluster_asks_for_everything_when_nothing_is_sent() {
    let (sent, total) = played(ProbeClusterMode::Uniform, |_| 0);
    let mut expected = vec![(0, 1_100), (20, 2_860), (40, 4_290), (50, 5_720)];
    expected.extend([(70, 7_150), (90, 8_580), (100, 8_580)]);
    expected.extend([(110, 8_580), (120, 8_580), (130, 8_580)]);
    assert_eq!((sent, total), (expected, 0));
}

#[test]
fn a_linear_chirp_has_shorter_and_shorter_buckets() {
    // 1 + 2 + 3 intervals hold the 6 buckets, so 3 buckets of 3, 2 and 1 times 16,666,666 ns
    let after = [(110, 1_100), (120, 1_100), (130, 1_100)];
    let (sent, total) = played(ProbeClusterMode::LinearChirp, |bytes| bytes);
    let mut expected = vec![(0, 1_100), (50, 1_760), (90, 1_430), (100, 1_100)];
    expected.extend(after);
    assert_eq!((sent, total), (expected, 4_290 + 4 * 1_100));

    let (sent, _) = played(ProbeClusterMode::LinearChirp, |bytes| bytes / 2);
    let mut expected = vec![(0, 1_100), (50, 2_310), (90, 2_585), (100, 1_293)];
    expected.extend(after);
    assert_eq!(sent, expected);

    let (sent, total) = played(ProbeClusterMode::LinearChirp, |_| 0);
    let mut expected = vec![(0, 1_100), (50, 2_860), (90, 4_290), (100, 4_290)];
    expected.extend([(110, 4_290), (120, 4_290), (130, 4_290)]);
    assert_eq!((sent, total), (expected, 0));
}

#[test]
fn a_late_caller_gets_the_same_calls_with_the_same_times() {
    let events = |times: &[i64]| {
        let mut prober = Prober::new();
        prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 3);
        let mut events = Vec::new();
        for at in times {
            events.extend(prober.process(*at));
        }
        (events, prober.next_wake_up(), prober.debug_state())
    };
    let late = events(&[3 + 180 * MS]);
    let every_wake_up: Vec<i64> = (0..=18).map(|i| 3 + i * 10 * MS).collect();
    assert_eq!(late, events(&every_wake_up));
    assert_eq!(late, events(&[4, 7 * MS, 47 * MS, 47 * MS, 3 + 180 * MS]));
    assert_eq!(late.0[2], send(3 + 20 * MS, 2_860));
    assert_eq!(late.1, Some(3 + 190 * MS));
}

#[test]
fn a_call_comes_after_the_wake_up_of_the_same_instant() {
    let mut prober = Prober::new();
    let info = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
    prober.probes_sent(5_000, 20 * MS);
    // the wake-up at 20 ms did not know of the 5,000 bytes, the one at 40 ms has nothing to ask for
    let expected = [switch(0, info), send(0, 1_100), send(20 * MS, 2_860)];
    assert_eq!(prober.process(40 * MS), expected);
    // 720 bytes are missing, and it never asks for less than the minimum
    assert_eq!(prober.process(50 * MS), [send(50 * MS, 1_100)]);
}

#[test]
fn a_bucket_ends_after_its_time_and_not_at_it() {
    let mut prober = Prober::new();
    prober.add_cluster(ProbeClusterMode::Uniform, goal(400_000, 600_000, 0), 0);
    assert_eq!(
        play(&mut prober, 30 * MS, |bytes| bytes),
        [(0, 1_100), (20, 1_100), (30, 1_100)]
    );
}

#[test]
fn a_cluster_that_is_done_goes_away() {
    let mut prober = Prober::new();
    let info = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
    let _ = prober.process(0);

    let other = ProbeClusterInfo {
        id: ProbeClusterId(2),
        ..info
    };
    prober.cluster_done(&other, 4 * MS);
    assert!(prober.is_running(4 * MS));

    prober.cluster_done(&info, 5 * MS);
    assert!(!prober.is_running(5 * MS));
    assert_eq!(
        prober.get_active_cluster_id(5 * MS),
        PROBE_CLUSTER_ID_INVALID
    );
    // Go's goroutine wakes up once more and ends
    assert_eq!(prober.next_wake_up(), Some(10 * MS));
    assert_eq!(prober.process(10 * MS), []);
    assert_eq!(prober.next_wake_up(), None);
}

#[test]
fn the_next_cluster_starts_at_the_next_wake_up() {
    let mut prober = Prober::new();
    let first = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
    let second = prober.add_cluster(ProbeClusterMode::LinearChirp, GOAL, 0);
    assert_eq!(
        (first.id, second.id),
        (ProbeClusterId(1), ProbeClusterId(2))
    );
    assert_eq!(prober.process(0), [switch(0, first), send(0, 1_100)]);

    prober.cluster_done(&second, 4 * MS); // it waits, so nothing happens
    assert_eq!(prober.get_active_cluster_id(4 * MS), first.id);

    prober.cluster_done(&first, 5 * MS);
    assert!(prober.is_running(5 * MS));
    assert_eq!(
        prober.get_active_cluster_id(5 * MS),
        PROBE_CLUSTER_ID_INVALID
    );
    let at = 10 * MS;
    assert_eq!(prober.process(at), [switch(at, second), send(at, 1_100)]);
    assert_eq!(prober.debug_state().clusters.len(), 1);
}

#[test]
fn a_late_answer_makes_the_next_cluster_the_active_one() {
    for done_twice in [false, true] {
        let mut prober = Prober::new();
        let first = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
        let second = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
        let _ = prober.process(0);
        prober.cluster_done(&first, 5 * MS);
        if done_twice {
            prober.cluster_done(&first, 7 * MS);
        } else {
            prober.probes_sent(300, 7 * MS);
        }
        assert_eq!(prober.process(7 * MS), [switch(7 * MS, second)]);
        assert_eq!(prober.get_active_cluster_id(7 * MS), second.id);
        // and it counts from its first wake-up, not from the switch
        assert_eq!(prober.debug_state().clusters[0].start_time, None);
        assert_eq!(prober.process(10 * MS), [send(10 * MS, 1_100)]);
        let cluster = prober.debug_state().clusters[0];
        assert_eq!(cluster.start_time, Some(10 * MS));
        assert_eq!(cluster.probe_bytes_sent, if done_twice { 0 } else { 300 });
    }
}

#[test]
fn reset_removes_every_cluster_whatever_its_information_says() {
    for id in [0, 1, 9] {
        let mut prober = Prober::new();
        prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
        prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
        let _ = prober.process(30 * MS);
        let info = ProbeClusterInfo {
            id: ProbeClusterId(id),
            ..PROBE_CLUSTER_INFO_INVALID
        };
        prober.reset(&info, 35 * MS);
        assert!(!prober.is_running(35 * MS));
        prober.probes_sent(1_100, 36 * MS);
        assert_eq!(prober.process(100 * MS), []);
        assert_eq!(prober.next_wake_up(), None);

        // the numbers go on
        let info = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 100 * MS);
        assert_eq!(info.id, ProbeClusterId(3));
        assert_eq!(prober.process(100 * MS).len(), 2);
    }
}

/// The difference from LiveKit at the head of the file: there two goroutines would run from 10 ms on.
#[test]
fn a_cluster_added_before_the_old_wake_up_has_one_runner() {
    let mut prober = Prober::new();
    let first = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 0);
    let _ = prober.process(0);
    prober.cluster_done(&first, 5 * MS);
    let second = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, 7 * MS);
    let expected = [switch(7 * MS, second), send(7 * MS, 1_100)];
    assert_eq!(prober.process(16 * MS), expected);
    assert_eq!(prober.next_wake_up(), Some(17 * MS));
}

#[test]
fn a_goal_without_a_rate_adds_nothing() {
    let mut prober = Prober::new();
    for desired in [0, -1, i64::MIN] {
        let info = prober.add_cluster(ProbeClusterMode::Uniform, goal(0, desired, 200 * MS), 0);
        assert_eq!(info, PROBE_CLUSTER_INFO_INVALID);
    }
    assert_eq!(prober.next_wake_up(), None);
    assert_eq!(prober.debug_state().cluster_id, 0);
}

/// Desired bytes, base sleep duration, number of buckets, first and last bucket.
fn shape(mode: ProbeClusterMode, goal: ProbeClusterGoal) -> (i64, i64, usize, Bucket, Bucket) {
    let state = Cluster::new(ProbeClusterId(1), mode, goal, 0)
        .unwrap()
        .debug_state();
    assert_eq!(state.bucket_idx, 0);
    (
        state.info.goal.desired_bytes,
        state.base_sleep_duration,
        state.num_buckets,
        state.bucket,
        state.last_bucket,
    )
}

fn bucket(expected_elapsed_duration: i64, expected_probe_bytes_sent: i64) -> Bucket {
    Bucket {
        expected_elapsed_duration,
        expected_probe_bytes_sent,
    }
}

#[test]
fn goals_at_the_limits() {
    use ProbeClusterMode::{LinearChirp, Uniform};

    // no time: one bucket of the shortest length
    let one = bucket(10 * MS, 1);
    for duration in [0, 1] {
        for mode in [Uniform, LinearChirp] {
            let none = goal(400_000, 600_000, duration);
            assert_eq!(shape(mode, none), (1, 10 * MS, 1, one, one));
        }
    }
    let short = bucket(10 * MS, 250);
    assert_eq!(
        shape(Uniform, goal(400_000, 600_000, 10 * MS - 1)),
        (750, 10 * MS, 1, short, short)
    );
    // the chirp would sleep 7.5 ms and is held at 10 ms
    let two = goal(400_000, 600_000, 30 * MS);
    assert_eq!(
        shape(Uniform, two),
        (
            2_251,
            15 * MS,
            2,
            bucket(15 * MS, 251),
            bucket(30 * MS, 502)
        )
    );
    assert_eq!(
        shape(LinearChirp, two),
        (
            2_251,
            10 * MS,
            2,
            bucket(20 * MS, 189),
            bucket(30 * MS, 378)
        )
    );
    // the media alone reaches the rate, or more than it
    assert_eq!(
        shape(Uniform, goal(600_000, 600_000, 60 * MS)),
        (4_501, 15 * MS, 4, bucket(15 * MS, 1), bucket(60 * MS, 4))
    );
    assert_eq!(
        shape(Uniform, goal(900_000, 600_000, 60 * MS)),
        (
            4_501,
            15 * MS,
            4,
            bucket(15 * MS, -449),
            bucket(60 * MS, -1_796)
        )
    );
    // very large rates, the second with a difference that wraps to -1
    assert_eq!(
        shape(Uniform, goal(1 << 31, 1 << 50, 200 * MS)),
        (
            28_147_497_671_066,
            18_181_818,
            11,
            bucket(18_181_818, 2_345_620_331_999),
            bucket(199_999_998, 25_801_823_651_989)
        )
    );
    assert_eq!(
        shape(Uniform, goal(i64::MIN, i64::MAX, 60 * MS)),
        (
            69_175_290_276_410_816,
            15 * MS,
            4,
            bucket(15 * MS, 1),
            bucket(60 * MS, 4)
        )
    );
    // the longest probe of the regulator
    assert_eq!(
        shape(LinearChirp, goal(1_500_000, 3_000_000, 20_000 * MS)),
        (
            7_500_001,
            19_323_671,
            45,
            bucket(869_565_195, 3_621),
            bucket(19_999_999_485, 162_945)
        )
    );
}

#[test]
fn a_negative_duration_divides_by_zero_as_go_does() {
    // 0 intervals: a negative number divided by 0 is -Inf, and Go makes that the lowest number
    let all = bucket(10 * MS, i64::MIN);
    assert_eq!(
        shape(ProbeClusterMode::Uniform, goal(400_000, 600_000, -5 * MS)),
        (-375, 10 * MS, 1, all, all)
    );
}

#[test]
fn a_complete_cluster_sleeps_no_more() {
    let new = |id| Cluster::new(ProbeClusterId(id), ProbeClusterMode::Uniform, GOAL, 0).unwrap();
    let mut cluster = new(1);
    assert_eq!(cluster.process(0), (SLEEP_DURATION_MIN, BYTES_PER_PROBE));
    let result = ProbeClusterResult {
        is_completed: true,
        ..ProbeClusterResult::default()
    };
    cluster.mark_completed(result);
    assert_eq!(cluster.process(20 * MS), (0, 0));
    assert!(cluster.debug_state().is_complete);
    assert_eq!(cluster.info().result, result);

    // the runner goes on with the next one at the same instant
    let mut prober = Prober::new();
    prober.clusters.extend([cluster, new(2)]);
    prober.front_is_active = true;
    prober.next_wake_up = Some(9);
    let second = prober.clusters[1].info();
    assert_eq!(prober.process(9), [switch(9, second), send(9, 1_100)]);
    assert_eq!(prober.next_wake_up(), Some(9 + 10 * MS));
}

#[test]
fn the_ends_of_the_numbers_do_not_panic() {
    let mut prober = Prober {
        cluster_id: u32::MAX,
        ..Prober::default()
    };
    // Go's counter wraps to the number that stands for "no cluster"
    let info = prober.add_cluster(ProbeClusterMode::Uniform, GOAL, i64::MAX - 1);
    assert_eq!(info.id, PROBE_CLUSTER_ID_INVALID);
    assert_eq!(prober.process(i64::MAX).len(), 2);
    assert_eq!(prober.next_wake_up(), None);
    prober.probes_sent(i64::MAX, i64::MAX);
    prober.probes_sent(1, i64::MAX);
    assert_eq!(prober.debug_state().clusters[0].probe_bytes_sent, i64::MIN);
}

#[test]
fn a_result_adds_up() {
    let result = ProbeClusterResult {
        start_time: Some(1_000 * MS),
        end_time: Some(3_000 * MS),
        bytes_probe: 1_000,
        bytes_non_probe_primary: 200,
        bytes_non_probe_rtx: 50,
        ..ProbeClusterResult::default()
    };
    assert_eq!(result.bytes(), 1_250);
    assert_eq!(result.duration(), 2_000 * MS);
    assert_eq!(result.bitrate(), 5_000.0);

    let at_once = ProbeClusterResult {
        end_time: result.start_time,
        ..result
    };
    assert_eq!(at_once.bitrate(), 0.0);
    let not_ended = ProbeClusterResult {
        end_time: None,
        ..result
    };
    assert_eq!(not_ended.duration(), -1_000 * MS);
}
