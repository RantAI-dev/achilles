//! LiveKit has no tests for this file. Each value here follows from reading the Go code.
#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::{Counters, ProbeObserver};
use crate::ccutils::prober::{
    PROBE_CLUSTER_ID_INVALID, PROBE_CLUSTER_INFO_INVALID, ProbeClusterGoal, ProbeClusterId,
    ProbeClusterInfo, ProbeClusterResult,
};

const MS: i64 = 1_000_000;
const ID: ProbeClusterId = ProbeClusterId(4);
const OTHER: ProbeClusterId = ProbeClusterId(5);

fn cluster(id: ProbeClusterId) -> ProbeClusterInfo {
    ProbeClusterInfo {
        id,
        created_at: Some(1),
        goal: ProbeClusterGoal {
            available_bandwidth_bps: 1_200_000,
            expected_usage_bps: 1_000_000,
            desired_bps: 1_800_000,
            duration: 100 * MS,
            desired_bytes: 5_000,
        },
        result: ProbeClusterResult::default(),
    }
}

fn started(now: i64) -> ProbeObserver {
    let mut observer = ProbeObserver::new();
    observer.start_probe_cluster(cluster(ID), now);
    observer
}

#[test]
fn a_new_observer_counts_nothing() {
    let mut observer = ProbeObserver::new();
    let state = observer.debug_state();
    assert!(!state.is_in_probe);
    assert_eq!(state.pci, PROBE_CLUSTER_INFO_INVALID);
    // also not for the number that stands for "no cluster", which is the one it holds
    assert_eq!(
        observer.record_packet(9_000, false, PROBE_CLUSTER_ID_INVALID, true, 7),
        None
    );
    for id in [PROBE_CLUSTER_ID_INVALID, ID] {
        assert_eq!(
            observer.end_probe_cluster(id, 7),
            PROBE_CLUSTER_INFO_INVALID
        );
    }
    assert_eq!(observer.debug_state(), state);
}

#[test]
fn a_start_forgets_the_result_it_was_given() {
    let mut observer = ProbeObserver::new();
    let mut given = cluster(ID);
    given.result.bytes_probe = 77;
    given.result.end_time = Some(3);
    // time 0 is a time here, not "not set"
    observer.start_probe_cluster(given, 0);
    let state = observer.debug_state();
    assert!(state.is_in_probe);
    assert_eq!((state.pci.id, state.pci.goal), (ID, given.goal));
    assert_eq!(state.pci.created_at, Some(1));
    let expected = ProbeClusterResult {
        start_time: Some(0),
        ..ProbeClusterResult::default()
    };
    assert_eq!(state.pci.result, expected);
}

#[test]
fn each_kind_of_packet_has_its_own_counters() {
    let mut observer = started(10);
    // a probe on the RTX stream is a probe
    for (size, is_rtx, is_probe) in [
        (100, false, false),
        (110, false, false),
        (120, false, false),
        (200, true, false),
        (210, true, false),
        (300, true, true),
        (310, false, true),
        (0, false, true),
        (320, false, true),
    ] {
        assert_eq!(observer.record_packet(size, is_rtx, ID, is_probe, 20), None);
    }
    // a packet of another cluster and one of no cluster do not count
    for id in [OTHER, PROBE_CLUSTER_ID_INVALID] {
        assert_eq!(observer.record_packet(9_000, false, id, false, 20), None);
    }

    let info = observer.end_probe_cluster(ID, 30);
    let expected = ProbeClusterResult {
        start_time: Some(10),
        end_time: Some(30),
        packets_probe: 4,
        bytes_probe: 930,
        packets_non_probe_primary: 3,
        bytes_non_probe_primary: 330,
        packets_non_probe_rtx: 2,
        bytes_non_probe_rtx: 410,
        is_completed: false,
    };
    assert_eq!(info.result, expected);
    assert_eq!(info.id, ID);
    assert_eq!(observer.counters(), Counters::default());
}

#[test]
fn it_is_complete_with_all_bytes_and_all_the_time() {
    // bytes are one short at the time, then met exactly
    let mut observer = started(0);
    assert_eq!(
        observer.record_packet(4_999, false, ID, false, 100 * MS),
        None
    );
    assert_eq!(
        observer.record_packet(1, false, ID, true, 101 * MS),
        Some(ID)
    );
    assert_eq!(observer.debug_state().pci.result.end_time, Some(101 * MS));

    // the time is one tick short with all bytes, then met exactly by a packet without any
    let mut observer = started(7);
    assert_eq!(observer.record_packet(5_000, false, ID, true, 7), None);
    assert_eq!(
        observer.record_packet(0, true, ID, false, 6 + 100 * MS),
        None
    );
    assert_eq!(
        observer.record_packet(0, true, ID, false, 7 + 100 * MS),
        Some(ID)
    );
}

#[test]
fn a_complete_cluster_counts_no_more_and_waits_for_its_end() {
    let mut observer = started(0);
    assert_eq!(
        observer.record_packet(5_000, false, ID, true, 100 * MS),
        Some(ID)
    );
    let state = observer.debug_state();
    assert!(state.is_in_probe);
    assert!(state.pci.result.is_completed);
    assert_eq!(
        observer.record_packet(5_000, false, ID, true, 110 * MS),
        None
    );
    assert_eq!(observer.debug_state(), state);

    // the end time stays the one of the last packet
    assert_eq!(observer.end_probe_cluster(ID, 200 * MS), state.pci);
    assert_eq!(state.pci.result.end_time, Some(100 * MS));

    // the information stays, but a second end gives nothing
    assert_eq!(observer.debug_state().pci, state.pci);
    assert!(!observer.debug_state().is_in_probe);
    assert_eq!(
        observer.end_probe_cluster(ID, 201 * MS),
        PROBE_CLUSTER_INFO_INVALID
    );
    assert_eq!(observer.counters(), Counters::default());
}

#[test]
fn another_cluster_neither_starts_nor_ends_the_active_one() {
    let mut observer = started(0);
    let before = observer.debug_state();
    observer.start_probe_cluster(cluster(OTHER), 5);
    for id in [OTHER, PROBE_CLUSTER_ID_INVALID] {
        assert_eq!(
            observer.end_probe_cluster(id, 6),
            PROBE_CLUSTER_INFO_INVALID
        );
    }
    let after = observer.debug_state();
    assert_eq!((after.is_in_probe, after.pci), (true, before.pci));
    assert_eq!(
        observer.counters(),
        Counters {
            start_when_already_active: 1,
            end_of_non_active_cluster: 2,
        }
    );

    assert_eq!(observer.end_probe_cluster(ID, 8).id, ID);
    observer.start_probe_cluster(cluster(OTHER), 9);
    let state = observer.debug_state();
    assert_eq!(state.pci.id, OTHER);
    assert_eq!(state.pci.result.start_time, Some(9));
}

#[test]
fn a_goal_of_nothing_is_reached_by_the_first_packet() {
    let mut observer = ProbeObserver::new();
    let empty = ProbeClusterInfo {
        goal: ProbeClusterGoal::default(),
        ..cluster(ID)
    };
    observer.start_probe_cluster(empty, 3);
    assert_eq!(observer.record_packet(0, false, ID, false, 3), Some(ID));
    let result = observer.end_probe_cluster(ID, 9).result;
    assert_eq!((result.start_time, result.end_time), (Some(3), Some(3)));
}
