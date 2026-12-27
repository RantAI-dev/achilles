//! What each track gets. LiveKit has no tests for the allocator: every value here follows from
//! reading the Go code. A line without a file is of `streamallocator.go`.
#![allow(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "tests"
)]

use super::test_support::{Bench, CAMERA, Call, K, SECOND, allocated, key, layer};
use super::{
    Event, PublisherId, StreamAllocatorConfig, StreamAllocatorState, StreamState, StreamStateInfo,
    TrackId, TrackKey,
};
use crate::bitrates::Bitrates;
use crate::buffer::INVALID_LAYER;
use crate::bwe::{CongestionState, CongestionStateChange};
use crate::forwarder::VideoPauseReason;
use crate::streamtrackermanager::TrackSource;

fn info(id: u64, state: StreamState) -> StreamStateInfo {
    StreamStateInfo {
        participant_id: PublisherId(id + 100),
        track_id: TrackId(id),
        state,
    }
}

fn without_layer(id: u64, pause_reason: VideoPauseReason, wake_key_frame: bool) -> Call {
    Call::Allocation {
        id,
        target: INVALID_LAYER,
        pause_reason,
        wake_key_frame,
    }
}

#[test]
fn the_first_track_gets_everything() {
    let mut bench = Bench::new(false);
    bench.add_camera(1);
    // one event, although Go posts twice (:340, :343): the second time the track is dirty (:615)
    assert_eq!(
        bench.state().events_queue,
        [Event::AllocateTrack(TrackId(1))]
    );
    assert!(bench.state().video_tracks[0].is_dirty);
    bench.run();
    // :937-942, and downtrack.go:1806-1809 for the order of the calls
    assert_eq!(
        bench.engine.calls,
        [Call::Layers(1), Call::Forwarder(1), allocated(1, 2, 3)]
    );
    assert!(!bench.state().video_tracks[0].is_dirty); // :681
    assert!(bench.output.stream_state_updates.is_empty()); // :1445-1464, no pause reason
    assert_eq!(bench.state().state, StreamAllocatorState::Stable);
}

#[test]
fn three_tracks_are_allocated_in_the_order_of_adding() {
    let mut bench = Bench::new(false);
    for id in [2, 3, 1] {
        bench.add_camera(id);
    }
    bench.run();
    assert_eq!(
        bench.effects(),
        [allocated(2, 2, 3), allocated(3, 2, 3), allocated(1, 2, 3)]
    );
}

#[test]
fn a_lower_capacity_is_shared_layer_by_layer() {
    let mut bench = Bench::cameras(3, false);
    bench.congest(SECOND, 1_000 * K);
    // :1204-1229. Everyone gets 0/0 to 1/1, which leaves 100 for the first 1/2
    assert_eq!(
        bench.effects(),
        [allocated(1, 1, 2), allocated(2, 1, 1), allocated(3, 1, 1)]
    );
    assert!(bench.is_deficient());
    assert!(bench.output.stream_state_updates.is_empty());
}

#[test]
fn a_track_that_steps_down_gives_its_bits_to_the_farthest() {
    let mut bench = Bench::cameras(3, false);
    bench.congest(SECOND, 1_000 * K);
    bench.forget();

    let (changed, max_layer) = bench
        .forwarder(2)
        .set_max_spatial_layer(0)
        .unwrap_or_default();
    assert!(changed);
    bench.alloc.on_subscribed_layer_changed(key(2), max_layer);
    assert_eq!(bench.state().video_tracks[1].max_layer, layer(0, 3)); // :533
    bench.run();
    // :968-983. 1/1 to 0/3 leaves 150 of 1000. Track 3 is 1.5 away, track 1 is 1.25 away, so track 3
    // gets 1/2 for 100. Then both are 1.25 away and need 100 of the last 50 (:1116-1142)
    assert_eq!(
        bench.effects(),
        [
            allocated(2, 0, 3),
            allocated(3, 1, 2),
            allocated(1, 1, 2),
            allocated(3, 1, 2)
        ]
    );
    assert_eq!(bench.targets(), [layer(1, 2), layer(0, 3), layer(1, 2)]);
}

/// Two cameras share 1000 at 1/3 each, the third one was muted and comes back.
fn third_comes_back(allow_pause: bool, capacity: i64) -> Bench {
    let mut bench = Bench::cameras(3, allow_pause);
    assert!(bench.forwarder(3).mute(true, true));
    bench.alloc.on_subscription_changed(key(3));
    bench.run();
    bench.congest(SECOND, capacity);
    bench.forget();
    assert!(bench.forwarder(3).mute(false, true));
    bench.alloc.on_subscription_changed(key(3));
    bench.run();
    bench
}

#[test]
fn a_track_that_comes_back_takes_from_the_best_offer() {
    for allow_pause in [false, true] {
        let mut bench = third_comes_back(allow_pause, 1_000 * K);
        // :1040-1075. No headroom. From 1/3 the best offer is 1/0, forwarder.go:1390-1419: 300 at a
        // cost of 3, and the ties 200 at 2 and 100 at 1 save less. That is enough for 0/0
        assert_eq!(bench.effects(), [allocated(1, 1, 0), allocated(3, 0, 0)]);
        assert_eq!(bench.targets(), [layer(1, 0), layer(1, 3), layer(0, 0)]);
        assert!(bench.output.stream_state_updates.is_empty());
    }
}

#[test]
fn the_nearest_track_of_the_lowest_priority_offers_first() {
    // 1/0 is out of reach for the first one
    let costly = [
        [50 * K, 75 * K, 100 * K, 150 * K],
        [400 * K, 500 * K, 600 * K, 700 * K],
        [1_000 * K, 1_200 * K, 1_400 * K, 1_600 * K],
    ];
    for (priority_of_second, offers) in [(1, allocated(2, 1, 0)), (5, allocated(1, 0, 2))] {
        let mut bench = Bench::new(false);
        bench.add(key(1), TrackSource::Camera, false, costly, layer(2, 3));
        bench.add_camera(2);
        bench.add_camera(3);
        bench.alloc.set_track_priority(key(2), priority_of_second);
        assert!(bench.forwarder(3).mute(true, true));
        bench.run();
        bench.congest(SECOND, 450 * K);
        assert_eq!(bench.targets(), [layer(0, 3), layer(1, 1), INVALID_LAYER]);
        bench.forget();
        assert!(bench.forwarder(3).mute(false, true));
        bench.alloc.on_subscription_changed(key(3));
        bench.run();
        // track.go:269-279. The second one is 1.5 away and the first one 2, but a lower priority
        // comes before that. Either offer is enough for the 50 of 0/0
        assert_eq!(bench.effects(), [offers, allocated(3, 0, 0)]);
    }
}

#[test]
fn a_track_that_comes_back_without_an_offer_is_paused_only_when_allowed() {
    // both others are at 0/0 already and have nothing to give
    let mut bench = third_comes_back(false, 100 * K);
    assert_eq!(bench.effects(), [allocated(3, 0, 0)]); // :1073-1075
    assert_eq!(bench.targets(), [layer(0, 0); 3]);

    let bench = third_comes_back(true, 100 * K);
    // :1076-1080
    assert_eq!(
        bench.effects(),
        [without_layer(3, VideoPauseReason::Bandwidth, false)]
    );
    assert_eq!(
        bench.output.stream_state_updates[0].stream_states,
        [info(3, StreamState::Paused)]
    );
}

#[test]
fn a_track_that_comes_back_climbs_in_steps_of_the_headroom() {
    let mut bench = Bench::cameras(2, false);
    assert!(bench.forwarder(2).mute(true, true));
    bench.alloc.on_subscription_changed(key(2));
    bench.run();
    // 1/3 for 500 leaves 80, as 2/0 needs 100 more
    bench.congest(SECOND, 580 * K);
    assert_eq!(bench.targets(), [layer(1, 3), INVALID_LAYER]);
    bench.forget();
    assert!(bench.forwarder(2).mute(false, true));
    bench.alloc.on_subscription_changed(key(2));
    bench.run();
    // :993-1034. The 80 are not lowered from layer to layer, and forwarder.go:1177 adds what the
    // layer before has. So every step up to 80 is taken: 50, 25, 25, 50, 50. The next one is 100
    assert_eq!(bench.effects(), [allocated(2, 1, 0)]);
}

#[test]
fn an_overridden_capacity_up_makes_everything_stable_again() {
    let mut bench = Bench::cameras(2, false);
    bench.congest(SECOND, 1_000 * K);
    assert_eq!(bench.targets(), [layer(1, 3); 2]);
    bench.forget();

    bench.alloc.set_channel_capacity(2_400 * K);
    bench.run();
    // 2/1 for both is 1800, then 300 each for 2/2 is all of it
    assert_eq!(bench.targets(), [layer(2, 2); 2]);
    assert!(bench.is_deficient());

    bench.alloc.set_channel_capacity(3_000 * K);
    bench.run();
    assert_eq!(bench.targets(), [layer(2, 3); 2]);
    assert!(!bench.is_deficient());
    // the estimate itself is not touched, and 0 changes no track (:846-854)
    bench.forget();
    bench.alloc.set_channel_capacity(0);
    bench.run();
    assert!(bench.effects().is_empty());
    assert_eq!(bench.state().overridden_channel_capacity, 0);
    assert_eq!(bench.state().committed_channel_capacity, 1_000 * K);
}

const SHARE: Bitrates = [
    [200 * K, 250 * K, 300 * K, 350 * K],
    [800 * K, 1_000 * K, 1_200 * K, 1_500 * K],
    [0; 4],
];

#[test]
fn a_share_with_two_layers_goes_before_the_cameras() {
    let mut bench = Bench::cameras(2, false);
    bench.add(key(3), TrackSource::ScreenShare, true, SHARE, layer(1, 3));
    bench.run();
    let priorities: Vec<u8> = bench
        .state()
        .video_tracks
        .iter()
        .map(|t| t.priority)
        .collect();
    assert_eq!(priorities, [1, 1, 255]); // track.go:86-102
    bench.congest(SECOND, 1_500 * K);
    // track.go:217-233, the share has the first shot at each layer. All get 0/3 for 650, then 1/0 for
    // 450 and 50 each, then the share gets 1/1 for 200 of the last 300 and the first camera the rest
    assert_eq!(
        bench.effects(),
        [allocated(3, 1, 1), allocated(1, 1, 1), allocated(2, 1, 0)]
    );
}

#[test]
fn a_new_priority_shares_again_only_when_deficient() {
    let mut bench = Bench::cameras(3, false);
    bench.alloc.set_track_priority(key(3), 0);
    assert!(bench.state().events_queue.is_empty()); // the same as the default, :364

    bench.alloc.set_track_priority(key(3), 7);
    bench.alloc.set_track_priority(key(2), 5);
    // one event for both, :364-370
    assert_eq!(bench.state().events_queue, [Event::AllocateAllTracks]);
    bench.run();
    assert!(bench.effects().is_empty()); // :695

    bench.congest(SECOND, 1_000 * K);
    assert_eq!(
        bench.effects(),
        [allocated(3, 1, 2), allocated(2, 1, 1), allocated(1, 1, 1)]
    );
    bench.forget();
    bench.alloc.set_track_priority(key(1), 9);
    bench.run();
    assert_eq!(
        bench.effects(),
        [allocated(1, 1, 2), allocated(3, 1, 1), allocated(2, 1, 1)]
    );
}

/// One camera and a share of 500 with one layer.
fn with_plain_share(config: StreamAllocatorConfig, allow_pause: bool) -> Bench {
    let mut bench = Bench::with(config, true, allow_pause);
    bench.add_camera(1);
    let mut bitrates = [[0; 4]; 3];
    bitrates[0][0] = 500 * K;
    bench.add(
        key(2),
        TrackSource::ScreenShare,
        false,
        bitrates,
        layer(0, 0),
    );
    bench.run();
    bench
}

#[test]
fn a_share_with_one_layer_is_exempt() {
    let mut bench = with_plain_share(StreamAllocatorConfig::default(), false);
    bench.congest(SECOND, 1_000 * K);
    // :1176-1188, its 500 come off first
    assert_eq!(bench.effects(), [allocated(2, 0, 0), allocated(1, 1, 3)]);

    let config = StreamAllocatorConfig {
        disable_estimation_unmanaged_tracks: true,
        ..StreamAllocatorConfig::default()
    };
    let mut bench = with_plain_share(config, false);
    bench.congest(SECOND, 1_000 * K);
    // :1185, they do not come off
    assert_eq!(bench.effects(), [allocated(2, 0, 0), allocated(1, 2, 1)]);
}

#[test]
fn an_exempt_share_can_leave_nothing() {
    let mut bench = with_plain_share(StreamAllocatorConfig::default(), true);
    bench.congest(SECOND, 400 * K);
    // :1190-1202
    assert_eq!(
        bench.effects(),
        [
            allocated(2, 0, 0),
            without_layer(1, VideoPauseReason::Bandwidth, false)
        ]
    );
    // and it is not asked to give anything when it changes itself, :937
    bench.forget();
    bench.alloc.on_available_layers_changed(key(2));
    bench.run();
    assert_eq!(bench.effects(), [allocated(2, 0, 0)]);
}

#[test]
fn a_video_that_does_not_fit_keeps_the_lowest_layer_or_pauses() {
    let mut bench = Bench::cameras(3, false);
    bench.congest(SECOND, 100 * K);
    // forwarder.go:1190-1193, the third 0/0 is taken although nothing is left
    assert_eq!(
        bench.effects(),
        [allocated(1, 0, 0), allocated(2, 0, 0), allocated(3, 0, 0)]
    );
    assert!(bench.output.stream_state_updates.is_empty());

    let mut bench = Bench::cameras(3, true);
    bench.congest(SECOND, 100 * K);
    assert_eq!(
        bench.effects(),
        [
            allocated(1, 0, 0),
            allocated(2, 0, 0),
            without_layer(3, VideoPauseReason::Bandwidth, true)
        ]
    );
    assert_eq!(bench.output.stream_state_updates.len(), 1);
    assert_eq!(
        bench.output.stream_state_updates[0].stream_states,
        [info(3, StreamState::Paused)]
    );
    // track.go:82-84
    assert!(bench.alloc.is_subscribe_mutable(TrackId(2)));
    assert!(!bench.alloc.is_subscribe_mutable(TrackId(3)));
    assert!(bench.alloc.is_subscribe_mutable(TrackId(4))); // :608

    // the forwarder says that it runs again
    bench.forget();
    bench.alloc.on_resume(key(3));
    bench.run();
    assert_eq!(
        bench.output.stream_state_updates[0].stream_states,
        [info(3, StreamState::Active)]
    );
    assert!(bench.alloc.is_subscribe_mutable(TrackId(3)));
}

#[test]
fn without_any_capacity_every_managed_track_is_paused_in_one_update() {
    let mut bench = Bench::cameras(2, true);
    bench.congest(SECOND, 0);
    // :1193-1202
    assert_eq!(
        bench.effects(),
        [
            without_layer(1, VideoPauseReason::Bandwidth, false),
            without_layer(2, VideoPauseReason::Bandwidth, false)
        ]
    );
    assert_eq!(bench.output.stream_state_updates.len(), 1);
    assert_eq!(
        bench.output.stream_state_updates[0].stream_states,
        [info(1, StreamState::Paused), info(2, StreamState::Paused)]
    );
}

#[test]
fn the_minimum_capacity_replaces_a_lower_estimate() {
    let config = StreamAllocatorConfig {
        min_channel_capacity: 150 * K,
        ..StreamAllocatorConfig::default()
    };
    let mut bench = Bench::with(config, true, true);
    bench.add_camera(1);
    bench.run();
    bench.congest(SECOND, 10 * K);
    assert_eq!(bench.effects(), [allocated(1, 0, 3)]); // :1258-1259
}

#[test]
fn allow_pause_changes_only_later_passes() {
    let mut bench = Bench::cameras(3, false);
    bench.congest(SECOND, 100 * K);
    bench.forget();
    bench.alloc.set_allow_pause(true);
    bench.run();
    assert_eq!(bench.events(), [Event::SetAllowPause(true)]);
    assert!(bench.effects().is_empty()); // :842-844
    assert!(bench.state().allow_pause);
}

#[test]
fn mute_and_resume() {
    let mut bench = Bench::cameras(1, false);
    bench.alloc.on_resume(key(1));
    bench.alloc.on_resume(key(1));
    bench.run();
    // :829-840, the second one changes nothing
    assert_eq!(bench.output.stream_state_updates.len(), 1);
    assert_eq!(
        bench.output.stream_state_updates[0].stream_states,
        [info(1, StreamState::Active)]
    );

    bench.forget();
    assert!(bench.forwarder(1).mute(true, true));
    bench.alloc.on_subscription_changed(key(1));
    bench.run();
    assert_eq!(
        bench.effects(),
        [without_layer(1, VideoPauseReason::Muted, true)]
    );
    // streamstateupdate.go:64-65, inactive is not told
    assert_eq!(
        bench.state().video_tracks[0].stream_state,
        StreamState::Inactive
    );
    assert!(bench.output.stream_state_updates.is_empty());

    bench.forget();
    assert!(bench.forwarder(1).mute(false, true));
    bench.alloc.on_subscription_changed(key(1));
    bench.alloc.on_resume(key(1));
    bench.run();
    assert_eq!(bench.effects(), [allocated(1, 2, 3)]);
    assert_eq!(
        bench.output.stream_state_updates[0].stream_states,
        [info(1, StreamState::Active)]
    );
}

#[test]
fn a_bitrate_that_is_not_known_is_not_made_up() {
    let mut bench = Bench::new(false);
    bench.add(key(1), TrackSource::Camera, false, [[0; 4]; 3], layer(2, 3));
    bench.add_camera(2);
    bench.run();
    // it may forward what comes, but counts as 0
    assert_eq!(bench.targets()[0], layer(2, 3));
    bench.congest(SECOND, 500 * K);
    // the other one gets all, the rest is what forwarder.go:1466-1479 does without a bitrate
    assert_eq!(
        bench.effects(),
        [
            without_layer(1, VideoPauseReason::FeedDry, true),
            allocated(2, 1, 3)
        ]
    );
    let state = bench.forwarder(1).debug_state();
    assert_eq!(state.last_allocation.bandwidth_requested, 0);
    assert_eq!(state.last_allocation.bandwidth_needed, 0);
    assert!(!state.last_allocation.is_deficient);
}

#[test]
fn a_forwarder_that_answers_invalid_is_skipped() {
    let mut bench = Bench::cameras(3, false);
    // no table has layer 5, Go panics in the commit (forwarder.go:1433)
    assert!(bench.forwarder(2).set_max_spatial_layer(5).is_ok());
    bench.congest(SECOND, 1_000 * K);
    assert_eq!(bench.effects(), [allocated(1, 1, 2), allocated(3, 1, 1)]);
    // the failed track keeps what it had
    assert_eq!(bench.targets(), [layer(1, 2), layer(2, 3), layer(1, 1)]);
    assert_eq!(bench.alloc.counters().invalid, 1);
    assert_eq!(bench.alloc.counters().no_forwarder, 0);
    assert!(bench.is_deficient());
}

#[test]
fn a_track_without_a_forwarder_is_skipped() {
    let mut bench = Bench::cameras(3, false);
    bench.engine.track(key(2)).forwarder = None;
    bench.alloc.set_channel_capacity(1_000 * K);
    bench.run();
    assert_eq!(bench.effects(), [allocated(1, 1, 3), allocated(3, 1, 3)]);
    assert_eq!(bench.alloc.counters().no_forwarder, 1);

    // its own allocation and the look at the state after it
    bench.forget();
    bench.alloc.on_available_layers_changed(key(2));
    bench.run();
    assert!(bench.effects().is_empty());
    assert_eq!(bench.alloc.counters().no_forwarder, 2);
}

#[test]
fn a_disabled_allocator_gives_everything() {
    let mut bench = Bench::with(StreamAllocatorConfig::default(), false, true);
    bench.add_camera(1);
    bench.run();
    bench.forget();
    bench.alloc.set_channel_capacity(1);
    bench.run();
    assert!(bench.effects().is_empty()); // :1150-1153
    bench.alloc.on_available_layers_changed(key(1));
    bench.run();
    assert_eq!(bench.effects(), [allocated(1, 2, 3)]); // :937
}

#[test]
fn the_end_of_an_early_warning_allocates_everything_again() {
    let mut bench = Bench::cameras(2, false);
    let change = CongestionStateChange {
        from: CongestionState::EarlyWarning,
        to: CongestionState::None,
        estimated_available_channel_capacity: 5,
    };
    // the estimate from REMB never does this
    bench.alloc.post_event(Event::CongestionStateChange(change));
    bench.run();
    assert_eq!(bench.effects(), [allocated(1, 2, 3), allocated(2, 2, 3)]); // :865-872
    assert_eq!(bench.state().committed_channel_capacity, 0);
}

#[test]
fn a_replaced_track_keeps_its_place_and_an_old_instance_removes_nothing() {
    let mut bench = Bench::cameras(2, false);
    let new_key = TrackKey {
        id: TrackId(1),
        instance: 2,
    };
    bench.alloc.on_resume(key(1));
    bench.run();
    bench.forget();
    bench.add(new_key, TrackSource::Camera, false, CAMERA, layer(2, 3));
    let tracks = bench.state().video_tracks;
    assert_eq!([tracks[0].key, tracks[1].key], [new_key, key(2)]);
    assert_eq!(tracks[0].stream_state, StreamState::Inactive); // a new record, :327
    bench.run();
    assert_eq!(bench.effects(), [allocated(1, 2, 3)]);

    // :348, the pointer is another one. The event comes all the same, :355-357
    bench.alloc.remove_track(key(1));
    assert_eq!(bench.state().video_tracks.len(), 2);
    assert_eq!(bench.state().events_queue, [Event::AdjustState]);
    bench.alloc.remove_track(new_key);
    assert_eq!(bench.state().video_tracks.len(), 1);
    bench.run();
    assert!(bench.state().events_queue.is_empty());
}
