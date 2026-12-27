//! The state, the pings, the queue and the calls of the engine. Every value here follows from
//! reading the Go code. A line without a file is of `streamallocator.go`.
#![allow(
    clippy::unwrap_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "tests"
)]

use super::test_support::{Bench, Call, K, MS, SECOND, key, layer};
use super::{
    AddTrackParams, ConfigError, Event, PING_LONG, PING_SHORT, ProbeMode, StateChange,
    StreamAllocator, StreamAllocatorConfig, StreamAllocatorState, TrackId,
};
use crate::bwe::remotebwe::{RemoteBwe, RemoteBweConfig};

#[test]
fn the_defaults_are_those_of_livekit() {
    // :201-212
    let config = StreamAllocatorConfig::default();
    assert_eq!(config.min_channel_capacity, 0);
    assert!(!config.disable_estimation_unmanaged_tracks);
    assert_eq!(config.probe_mode, ProbeMode::Padding);
    assert_eq!(config.probe_overage_pct, 120);
    assert_eq!(config.probe_min_bps, 200_000);
    assert_eq!(config.paused_min_wait, 5 * SECOND);
    // :55-58
    assert_eq!(PING_LONG, 15 * SECOND);
    assert_eq!(PING_SHORT, 100 * MS);
}

#[test]
fn the_probe_mode_media_is_refused() {
    let config = StreamAllocatorConfig {
        probe_mode: ProbeMode::Media,
        ..StreamAllocatorConfig::default()
    };
    assert_eq!(
        StreamAllocator::new(config, true, false, 0).err(),
        Some(ConfigError::ProbeModeMedia)
    );
}

#[test]
fn a_new_allocator_waits_for_its_start() {
    let alloc = StreamAllocator::new(StreamAllocatorConfig::default(), true, false, 7).unwrap();
    let state = alloc.debug_state();
    // :260-285
    assert_eq!(state.last_rtt_time, 7 - 30 * SECOND);
    assert_eq!(state.state, StreamAllocatorState::Stable);
    assert_eq!(state.committed_channel_capacity, 0);
    assert_eq!(state.ping_generation, 0);
    assert_eq!(
        state.bwe,
        RemoteBwe::new(RemoteBweConfig::default(), 7).debug_state()
    );
    assert_eq!(alloc.next_wake_up(), None);

    // events from before the start wait for it, opsqueue.go:89-101
    let mut bench = Bench::new(false);
    bench.alloc = alloc;
    bench.alloc.add_track(key(1), &AddTrackParams::default());
    bench.run();
    assert!(bench.handled.is_empty());
    assert_eq!(
        bench.state().events_queue,
        [Event::AllocateTrack(TrackId(1))]
    );
    bench.alloc.start(9);
    assert_eq!(bench.alloc.next_wake_up(), Some(9 + PING_LONG));
    assert_eq!(bench.state().ping_generation, 1);
}

#[test]
fn the_state_sets_the_interval_of_the_pings() {
    let mut bench = Bench::cameras(1, false);
    assert_eq!(bench.alloc.next_wake_up(), Some(PING_LONG));
    let congested_at = bench.congest(SECOND, 300 * K);
    // :899-918
    assert_eq!(
        bench.output.state_changes,
        [StateChange {
            from: StreamAllocatorState::Stable,
            to: StreamAllocatorState::Deficient
        }]
    );
    assert_eq!(bench.state().ping_interval, PING_SHORT);
    assert_eq!(bench.state().ping_generation, 2);
    bench.forget();
    bench.advance(congested_at + 2 * PING_SHORT + 1);
    assert_eq!(
        bench.handled,
        [
            (congested_at + PING_SHORT, Event::PeriodicPing),
            (congested_at + 2 * PING_SHORT, Event::PeriodicPing)
        ]
    );

    let stable_at = congested_at + 250 * MS;
    bench.advance(stable_at);
    bench.alloc.set_channel_capacity(1_500 * K);
    bench.run();
    assert_eq!(
        bench.output.state_changes,
        [StateChange {
            from: StreamAllocatorState::Deficient,
            to: StreamAllocatorState::Stable
        }]
    );
    let state = bench.state();
    assert_eq!(state.next_ping, Some(stable_at + PING_LONG));
    assert_eq!(state.ping_interval, PING_LONG);
    assert_eq!(state.ping_generation, 3);
    // the estimate starts again (:911), the capacity of the allocator stays
    assert_eq!(
        state.bwe,
        RemoteBwe::new(RemoteBweConfig::default(), stable_at).debug_state()
    );
    assert_eq!(state.committed_channel_capacity, 300 * K);
}

#[test]
fn overdue_pings_are_one_ping_and_the_grid_stays() {
    // Go's ticker holds one tick and drops the others
    for (now, next) in [
        (15 * SECOND, 30 * SECOND),
        (30 * SECOND - 1, 30 * SECOND),
        (45 * SECOND, 60 * SECOND),
        (50 * SECOND, 60 * SECOND),
    ] {
        let mut bench = Bench::new(false);
        bench.engine.now = now;
        bench.run();
        // the handler reads the clock when it runs (:772-773)
        assert_eq!(bench.handled, [(now, Event::PeriodicPing)], "{now}");
        assert_eq!(bench.alloc.next_wake_up(), Some(next), "{now}");
    }
}

#[test]
fn a_ping_past_the_last_time_never_comes() {
    let mut bench = Bench::new(false);
    bench.engine.now = i64::MAX;
    bench.run();
    assert_eq!(bench.handled.len(), 1);
    assert_eq!(bench.alloc.next_wake_up(), None);
}

#[test]
fn a_ping_in_the_queue_outlives_a_change_of_the_interval() {
    let mut bench = Bench::cameras(1, false);
    bench.advance(SECOND);
    bench.alloc.set_channel_capacity(300 * K);
    bench.alloc.post_event(Event::PeriodicPing);
    bench.run();
    assert_eq!(
        bench.events(),
        [Event::SetChannelCapacity(300 * K), Event::PeriodicPing]
    );
    assert_eq!(bench.state().next_ping, Some(SECOND + PING_SHORT));
}

#[test]
fn the_round_trip_time_is_asked_every_second_or_third_long_ping() {
    let mut bench = Bench::new(false);
    bench.engine.rtt = Some(0.21);
    let mut asked = Vec::new();
    for i in 1..=5 {
        bench.forget();
        bench.advance(i * PING_LONG);
        if bench.effects() == [Call::Rtt] {
            asked.push(i);
        }
    }
    // :773, 30 s after the last time are not more than 30 s
    assert_eq!(asked, [1, 4]);
    // half of the new one and half of the old one, twice from 0.07
    let expected = 0.5 * 0.21 + 0.5 * (0.5 * 0.21 + 0.5 * 0.07);
    assert_eq!(bench.state().bwe.rtt, expected);
}

#[test]
fn a_remb_without_a_video_track_is_dropped_at_the_call() {
    let mut bench = Bench::new(false);
    bench.alloc.on_remb(1);
    bench.add_camera(1);
    // :416-419
    assert_eq!(
        bench.state().events_queue,
        [Event::AllocateTrack(TrackId(1))]
    );
    bench.alloc.on_remb(2);
    // and one that is in the queue is still handled without a track
    bench.alloc.remove_track(key(1));
    bench.run();
    assert_eq!(
        bench.events(),
        [
            Event::AllocateTrack(TrackId(1)),
            Event::Estimate(2),
            Event::AdjustState
        ]
    );
    assert_eq!(bench.state().bwe.last_received_estimate, 2);
}

#[test]
fn a_remb_is_taken_while_one_video_track_is_left() {
    let mut bench = Bench::cameras(2, false);
    bench.alloc.remove_track(key(1));
    bench.run();
    bench.forget();

    // the call has no SSRCs, so it does not matter whose the REMB named
    bench.remb(SECOND, 700 * K);
    assert_eq!(bench.events(), [Event::Estimate(700 * K)]);
    assert_eq!(bench.state().bwe.last_received_estimate, 700 * K);

    bench.alloc.remove_track(key(2));
    bench.run();
    bench.forget();
    let before = bench.state();
    bench.alloc.on_remb(500 * K);
    assert_eq!(bench.state(), before);
    bench.run();
    assert!(bench.events().is_empty());
}

#[test]
fn an_estimate_takes_the_nacks_before_the_usage() {
    let mut bench = Bench::cameras(2, false);
    bench.engine.track(key(1)).nacks = (10, 2);
    bench.engine.track(key(2)).nacks = (5, 0);
    bench.alloc.on_remb(1_000 * K);
    bench.run();
    // :704-714
    assert_eq!(
        bench.engine.calls,
        [
            Call::NackStats(1),
            Call::NackStats(2),
            Call::Layers(1),
            Call::Forwarder(1),
            Call::Layers(2),
            Call::Forwarder(2)
        ]
    );
    let nacks = bench.state().bwe.channel_observer.nack_tracker;
    assert_eq!((nacks.packets, nacks.repeated_nacks), (15, 2));
    assert_eq!(bench.state().bwe.last_expected_bandwidth_usage, 3_000 * K);

    // a total that went back wraps, track.go:196
    bench.engine.track(key(1)).nacks = (9, 2);
    bench.engine.track(key(2)).nacks = (5, 0);
    bench.alloc.on_remb(1_000 * K);
    bench.run();
    let nacks = bench.state().bwe.channel_observer.nack_tracker;
    assert_eq!((nacks.packets, nacks.repeated_nacks), (14, 2));
}

#[test]
fn changes_of_a_track_wait_as_one_event() {
    let mut bench = Bench::cameras(2, false);
    bench.alloc.on_available_layers_changed(key(1));
    bench.alloc.on_bitrate_availability_changed(key(1));
    bench.alloc.on_max_published_spatial_changed(key(2));
    bench.alloc.on_max_published_temporal_changed(key(1));
    bench.alloc.on_subscription_changed(key(2));
    bench.alloc.on_available_layers_changed(key(3));
    // :611-625
    let waiting = [
        Event::AllocateTrack(TrackId(1)),
        Event::AllocateTrack(TrackId(2)),
    ];
    assert_eq!(bench.state().events_queue, waiting);
    // :533, the layer is taken over although the track is dirty
    bench.alloc.on_subscribed_layer_changed(key(1), layer(0, 1));
    assert_eq!(bench.state().events_queue, waiting);
    assert_eq!(bench.state().video_tracks[0].max_layer, layer(0, 1));
    bench.run();
    // the same layer once more posts nothing
    bench.alloc.on_subscribed_layer_changed(key(1), layer(0, 1));
    assert!(bench.state().events_queue.is_empty());
    bench.alloc.on_subscribed_layer_changed(key(1), layer(0, 2));
    assert_eq!(bench.state().events_queue, waiting[..1]);
}
