//! Probes. Every value here follows from reading the Go code. A line without a file is of
//! `streamallocator.go`.
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "tests"
)]

use super::test_support::{Bench, CAMERA, Call, K, MS, SECOND, allocated, key, layer};
use super::{Event, PING_LONG, PING_SHORT, StreamAllocatorConfig, StreamAllocatorState};
use crate::bwe::CongestionState;
use crate::ccutils::prober::{ProbeClusterGoal, ProbeClusterId};
use crate::packet::MonoNanos;
use crate::streamtrackermanager::TrackSource;

/// One camera at 1/1 for 300 and a clear channel, at the ping that starts the first probe.
fn probing() -> (Bench, MonoNanos) {
    probing_at(300 * K)
}

/// The same with a capacity from 300 up to what 1/2 needs.
fn probing_at(capacity: i64) -> (Bench, MonoNanos) {
    let (mut bench, start) = before_the_probe(capacity);
    bench.advance(start);
    (bench, start)
}

/// The same before the ping, and the time of that ping.
fn before_the_probe(capacity: i64) -> (Bench, MonoNanos) {
    let mut bench = Bench::cameras(1, false);
    let congested_at = bench.congest(SECOND, capacity);
    assert_eq!(bench.targets(), [layer(1, 1)]);
    bench.reach_targets();
    // no probe in congestion, although there are pings
    bench.advance(congested_at + SECOND - 1);
    assert_eq!(bench.alloc.next_wake_up(), Some(congested_at + SECOND));
    // the window of the losses is over, nack_tracker.go:40-44
    bench.remb(congested_at + SECOND, capacity);
    assert_eq!(bench.state().bwe.congestion_state, CongestionState::None);
    assert_eq!(bench.state().active_probe_cluster_id, ProbeClusterId(0));
    bench.forget();

    (bench, congested_at + SECOND + PING_SHORT)
}

fn cluster_switch(events: &[Event]) -> ProbeClusterGoal {
    let Event::ProbeClusterSwitch(pci) = events[1] else {
        panic!("{events:?}");
    };
    pci.goal
}

#[test]
fn a_ping_starts_a_probe_and_the_prober_runs_at_once() {
    let (bench, start) = probing();
    assert_eq!(bench.handled[0], (start, Event::PeriodicPing));
    assert_eq!(bench.handled[1].0, start);
    // :1356-1382. From 300 to 1/2 is 100, times 1.2, but at least 200 more
    assert_eq!(
        cluster_switch(&bench.events()),
        ProbeClusterGoal {
            available_bandwidth_bps: 300 * K,
            expected_usage_bps: 300 * K,
            desired_bps: 500 * K,
            duration: 200 * MS,
            // prober.go:462, half a byte and the rounding on top of 12500
            desired_bytes: 12_501,
        }
    );
    // prober.go:554-556, the first round sends 1100
    assert_eq!(bench.handled[2..], [(start, Event::SendProbe(1100))]);
    // :784-797, :799-816
    assert_eq!(
        bench.effects(),
        [
            Call::StartProbe(1),
            Call::SetProbe(1, 1),
            Call::WriteProbe(1, 1100)
        ]
    );
    let state = bench.state();
    assert_eq!(state.active_probe_cluster_id, ProbeClusterId(1));
    assert_eq!(state.prober.clusters[0].probe_bytes_sent, 1100);
    assert_eq!(bench.alloc.next_wake_up(), Some(start + 10 * MS));
}

#[test]
fn a_next_layer_that_needs_no_more_bits_is_probed_too() {
    let (mut bench, start) = before_the_probe(300 * K);
    // 1/2 went down from 400 to the 300 of 1/1 since the last allocation
    bench.engine.track(key(1)).layers.bitrates[1][2] = 300 * K;
    bench.advance(start);
    // :1360-1365. Only less than 0 is skipped. 0 gets the 200 that a probe asks for at least
    let goal = cluster_switch(&bench.events());
    assert_eq!(goal.expected_usage_bps, 300 * K);
    assert_eq!(goal.desired_bps, 500 * K);
}

#[test]
fn a_track_added_during_a_probe_gets_its_cluster() {
    let (mut bench, _) = probing();
    // :341
    let cluster = bench.add(key(2), TrackSource::Camera, false, CAMERA, layer(2, 3));
    assert_eq!(cluster, ProbeClusterId(1));
}

#[test]
fn the_probe_bytes_go_through_the_tracks_until_they_are_enough() {
    let mut bench = Bench::cameras(3, false);
    bench.engine.track(key(1)).can_write_probes = false;
    bench.alloc.post_event(Event::SendProbe(600));
    bench.alloc.post_event(Event::SendProbe(0));
    bench.run();
    // :799-816, 3 packets of 275 of the second track are enough. Nothing for the 0 (:801)
    assert_eq!(
        bench.effects(),
        [Call::WriteProbe(1, 600), Call::WriteProbe(2, 600)]
    );
}

#[test]
fn a_probe_that_reaches_its_goal_raises_the_capacity_and_the_track() {
    let (mut bench, start) = probing();
    for i in 1..=3 {
        bench.remb(start + i * 10 * MS + 1, 600 * K);
    }
    bench.advance(start + PING_SHORT - 1);
    assert!(!bench.state().active_probe_goal_reached);
    bench.forget();

    // :738-745
    bench.advance(start + PING_SHORT);
    let state = bench.state();
    assert!(state.active_probe_goal_reached);
    assert_eq!(state.active_probe_cluster_id, ProbeClusterId(1));
    assert!(state.prober.clusters.is_empty());
    assert_eq!(
        bench.effects(),
        [Call::EndProbe(1), Call::SwapProbe(1, 1, 0)]
    );

    // Five round trips of 70 ms after its end (probe_controller.go:155-173), so at the fourth ping
    bench.forget();
    bench.advance(start + 4 * PING_SHORT);
    assert!(bench.effects().is_empty());
    bench.advance(start + 5 * PING_SHORT);
    // :748-765, :1102-1147. 300 of headroom for three steps of 100, and the last one leaves 0
    assert_eq!(
        bench.effects(),
        [allocated(1, 1, 2), allocated(1, 1, 3), allocated(1, 2, 0)]
    );
    let state = bench.state();
    assert_eq!(state.committed_channel_capacity, 600 * K);
    assert_eq!(state.active_probe_cluster_id, ProbeClusterId(0));
    assert_eq!(state.state, StreamAllocatorState::Deficient);
}

#[test]
fn a_probe_that_congests_changes_no_allocation() {
    // 50 of headroom, so a boost would try 1/2
    let (mut bench, start) = probing_at(350 * K);
    bench.remb(start + 10 * MS + 1, 290 * K);
    bench.remb(start + 20 * MS + 1, 280 * K);
    bench.forget();
    bench.remb(start + 30 * MS + 1, 270 * K);
    // :856-897, the estimate raises the event and the handler of it ends the probe
    let events = bench.events();
    assert_eq!(events[events.len() - 2], Event::Estimate(270 * K));
    assert!(matches!(
        events[events.len() - 1],
        Event::CongestionStateChange(change) if change.to == CongestionState::Congested
    ));
    let effects = bench.effects();
    assert_eq!(
        effects[effects.len() - 2..],
        [Call::EndProbe(1), Call::SwapProbe(1, 1, 0)]
    );
    assert!(bench.state().active_probe_congesting);
    assert_eq!(bench.state().committed_channel_capacity, 350 * K);

    bench.forget();
    bench.advance(start + 5 * PING_SHORT);
    // the goal is not asked for any more (:738), and a congesting probe boosts nothing (:758)
    assert!(bench.effects().is_empty());
    let state = bench.state();
    assert_eq!(state.active_probe_cluster_id, ProbeClusterId(0));
    assert_eq!(state.committed_channel_capacity, 350 * K);
    assert_eq!(state.bwe.congestion_state, CongestionState::None);
    // the next one comes 4.5 s after the start of this one, probe_regulator.go:80-106
    bench.advance(start + 45 * PING_SHORT);
    assert!(bench.effects().is_empty());
    bench.advance(start + 46 * PING_SHORT);
    assert_eq!(bench.effects()[0], Call::StartProbe(2));
}

#[test]
fn a_probe_ends_with_the_packet_that_completes_it() {
    let (mut bench, start) = probing();
    bench.forget();
    bench.advance(start + 300 * MS);
    let events = bench.events();
    let complete = Event::PacerProbeObserverClusterComplete(ProbeClusterId(1));
    let at = events.iter().position(|e| *e == complete).unwrap();
    // raised inside the write, handled right after it (:818-827)
    assert!(matches!(events[at - 1], Event::SendProbe(_)));
    assert!(bench.handled[at].0 > start + 200 * MS - 1);
    assert_eq!(
        bench.effects().last(),
        Some(&Call::SwapProbe(1, 1, 0)),
        "nothing is written after the end"
    );
    assert!(bench.effects().contains(&Call::EndProbe(1)));
    assert!(bench.state().prober.clusters.is_empty());
    assert_eq!(bench.state().active_probe_cluster_id, ProbeClusterId(1));
}

#[test]
fn a_state_change_stops_a_probe() {
    let (mut bench, start) = probing();
    bench.advance(start + 15 * MS);
    bench.forget();
    bench.alloc.set_channel_capacity(1_500 * K);
    bench.run();
    // :899-918
    assert_eq!(
        bench.effects(),
        [
            allocated(1, 2, 3),
            Call::EndProbe(1),
            Call::SwapProbe(1, 1, 0)
        ]
    );
    let state = bench.state();
    assert_eq!(state.state, StreamAllocatorState::Stable);
    assert_eq!(state.active_probe_cluster_id, ProbeClusterId(0));
    assert!(state.prober.clusters.is_empty());
    assert_eq!(state.next_ping, Some(start + 15 * MS + PING_LONG));
    bench.forget();
    bench.advance(start + SECOND);
    assert!(bench.handled.is_empty());
}

#[test]
fn a_change_of_a_track_stops_a_probe_and_leaves_the_cluster_active() {
    let (mut bench, start) = probing();
    bench.advance(start + 15 * MS);
    bench.forget();
    for _ in 0..2 {
        bench.alloc.on_available_layers_changed(key(1));
        bench.run();
    }
    // :932, :1087-1100. The second time the observer has no cluster 1 any more and answers 0
    assert_eq!(
        bench.effects(),
        [
            Call::EndProbe(1),
            Call::SwapProbe(1, 1, 0),
            Call::EndProbe(1),
            Call::SwapProbe(1, 0, 0)
        ]
    );
    assert_eq!(bench.state().active_probe_cluster_id, ProbeClusterId(1));
}

#[test]
fn no_probe_with_an_overridden_capacity() {
    let mut bench = Bench::cameras(1, false);
    bench.alloc.set_channel_capacity(300 * K);
    bench.run();
    assert!(bench.is_deficient());
    bench.reach_targets();
    bench.forget();
    bench.advance(SECOND);
    assert_eq!(bench.effects(), [Call::Rtt]); // :1321-1324
    bench.forget();
    bench.alloc.set_channel_capacity(0);
    bench.run();
    bench.advance(SECOND + PING_SHORT);
    assert_eq!(bench.effects()[0], Call::StartProbe(1));
}

#[test]
fn a_track_that_is_not_at_its_target_is_not_probed_for() {
    let mut bench = Bench::cameras(1, false);
    let congested_at = bench.congest(SECOND, 300 * K);
    bench.remb(congested_at + SECOND, 300 * K);
    bench.forget();
    bench.advance(congested_at + 2 * SECOND);
    assert!(bench.effects().is_empty()); // forwarder.go:1629-1633
}

#[test]
fn a_ping_goes_before_the_prober_at_the_same_instant() {
    let (mut bench, start) = probing();
    bench.engine.track(key(1)).can_write_probes = false;
    bench.advance(start + PING_SHORT - 1);
    assert_eq!(bench.state().next_ping, bench.alloc.next_wake_up());
    bench.forget();
    bench.advance(start + PING_SHORT);
    // The prober's round is the sixth bucket (18 181 818 ns each): 6 * 418 bytes, less the 1100
    // of the first round, prober.go:491-511 and :558-569
    assert_eq!(
        bench.events(),
        [Event::PeriodicPing, Event::SendProbe(6 * 418 - 1100)]
    );
    assert_eq!(bench.handled[0].0, bench.handled[1].0);
}

#[test]
fn a_late_wake_up_is_one_round_of_the_prober_at_the_time_it_runs() {
    let (mut bench, start) = probing();
    bench.engine.track(key(1)).can_write_probes = false;
    bench.advance(start + 35 * MS);
    bench.forget();
    // The rounds at 40, 50, .. 80 ms are missed. Go makes one, which goes on by one bucket: 3 * 418
    // bytes less the 1100 of the first round, and no fewer than 1100 (prober.go:290-291, :558-569)
    let late = start + 85 * MS;
    bench.engine.now = late;
    bench.run();
    assert_eq!(bench.handled, [(late, Event::SendProbe(1100))]);
    assert_eq!(bench.alloc.next_wake_up(), Some(late + 10 * MS));
}

#[test]
fn a_ping_that_ends_the_probe_leaves_the_prober_nothing_at_that_instant() {
    let (mut bench, start) = probing();
    bench.engine.track(key(1)).can_write_probes = false;
    for i in 1..=3 {
        bench.remb(start + i * 10 * MS + 1, 600 * K);
    }
    bench.advance(start + PING_SHORT - 1);
    bench.forget();
    bench.advance(start + PING_SHORT);
    // the round of the prober that is due now finds no cluster (prober.go:282-285)
    assert_eq!(bench.events(), [Event::PeriodicPing]);
    assert_eq!(
        bench.effects(),
        [Call::EndProbe(1), Call::SwapProbe(1, 1, 0)]
    );
}

#[test]
fn stop_ends_a_running_probe_once() {
    let (mut bench, start) = probing();
    bench.advance(start + 15 * MS);
    bench.forget();
    bench.alloc.on_remb(1);
    bench.alloc.stop(&mut bench.engine, start + 15 * MS);
    bench.alloc.stop(&mut bench.engine, start + 15 * MS);
    // :292-301
    assert_eq!(
        bench.effects(),
        [Call::EndProbe(1), Call::SwapProbe(1, 1, 0)]
    );
    assert_eq!(bench.alloc.next_wake_up(), None);
    // opsqueue.go:122-124 and :142-145, nothing is added and nothing is handled
    bench.alloc.set_allow_pause(true);
    bench.engine.now = start + SECOND;
    bench.run();
    assert!(bench.handled.is_empty());
    assert_eq!(bench.state().events_queue, [Event::Estimate(1)]);
}

#[test]
fn a_paused_connection_in_congestion_gets_a_new_estimate() {
    let mut bench = Bench::cameras(1, true);
    let congested_at = bench.congest(SECOND, 0);
    bench.forget();
    bench.engine.since_last_sent = StreamAllocatorConfig::default().paused_min_wait;
    bench.advance(congested_at + PING_SHORT);
    assert_eq!(bench.effects(), [Call::SinceLastSent, Call::Rtt]);
    assert_eq!(
        bench.state().bwe.congestion_state,
        CongestionState::Congested
    );

    bench.engine.since_last_sent += 1;
    bench.advance(congested_at + 2 * PING_SHORT);
    // :728-735. The new estimate allows a probe only after this instant
    assert_eq!(bench.state().bwe.congestion_state, CongestionState::None);
    assert_eq!(bench.state().active_probe_cluster_id, ProbeClusterId(0));
    bench.forget();
    bench.advance(congested_at + 3 * PING_SHORT);
    // to 0/0 is 50, so the least increase
    assert_eq!(cluster_switch(&bench.events()).desired_bps, 200 * K);
    // :728, the pacer is not asked without congestion
    assert_eq!(bench.effects()[0], Call::StartProbe(1));
}
