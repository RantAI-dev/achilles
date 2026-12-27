//! Translated from `pkg/sfu/forwarder_test.go`, up to line 754 and from line 995 on, in its order.
//! The transitions between them are in `transition_tests.rs`.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::{
    Forwarder, ForwarderConfig, Kind, Mime, VIDEO_ALLOCATION_DEFAULT, VideoAllocation,
    VideoLayerMode, VideoPauseReason,
};
use crate::bitrates::Bitrates;
use crate::buffer::{
    DEFAULT_MAX_LAYER, DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER,
    INVALID_LAYER_SPATIAL, VideoLayer,
};
use crate::packet::MonoNanos;

/// Go's tests read the clock. Nothing but the acquisition grace depends on it.
pub(super) const NOW: MonoNanos = 5_000_000_000;

pub(super) const EMPTY: Bitrates = [[0; 4]; 3];
/// `bitrates` of the tests with gaps.
pub(super) const GAPS: Bitrates = [[2, 3, 0, 0], [4, 0, 0, 5], [0, 7, 0, 0]];
/// `bitrates` of the tests with every layer.
pub(super) const FULL: Bitrates = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]];

pub(super) fn layer(spatial: i32, temporal: i32) -> VideoLayer {
    VideoLayer { spatial, temporal }
}

// forwarder_test.go:43-46
pub(super) fn disable(f: &mut Forwarder) {
    f.vls.set_current(INVALID_LAYER);
    f.vls.set_target(INVALID_LAYER);
}

// forwarder_test.go:48-59
fn new_forwarder(mime: Mime, clock_rate: u32, kind: Kind) -> Forwarder {
    let mut f = Forwarder::new(
        kind,
        ForwarderConfig {
            skip_reference_ts: true,
            disable_opportunistic_allocation: true,
            enable_start_at_desired_quality: true,
        },
    );
    f.determine_codec(mime, clock_rate, VideoLayerMode::Unused);
    f
}

/// `newForwarder(testutils.TestVP8Codec, webrtc.RTPCodecTypeVideo)`
pub(super) fn vp8() -> Forwarder {
    new_forwarder(Mime::Vp8, 90_000, Kind::Video)
}

/// `newForwarder(testutils.TestOpusCodec, webrtc.RTPCodecTypeAudio)`
pub(super) fn opus() -> Forwarder {
    new_forwarder(Mime::Opus, 48_000, Kind::Audio)
}

/// A VP8 forwarder that may have every layer and has seen every layer.
pub(super) fn vp8_all_layers() -> Forwarder {
    let mut f = vp8();
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);
    f.set_max_published_layer(DEFAULT_MAX_LAYER_SPATIAL, NOW);
    f.set_max_temporal_layer_seen(DEFAULT_MAX_LAYER_TEMPORAL);
    f
}

/// The call returned this allocation and the forwarder keeps it with its target.
#[track_caller]
pub(super) fn assert_allocation(f: &Forwarder, result: VideoAllocation, expected: VideoAllocation) {
    assert_eq!(result, expected);
    assert_eq!(f.last_allocation, expected);
    assert_eq!(f.target_layer(), expected.target_layer);
}

// forwarder_test.go:61-79, TestForwarderMute
#[test]
fn forwarder_mute() {
    let mut f = opus();
    assert!(!f.is_muted());
    assert!(!f.mute(false, true)); // no change in mute state
    assert!(!f.is_muted());

    assert!(!f.mute(true, false));
    assert!(!f.is_muted());

    assert!(f.mute(true, true));
    assert!(f.is_muted());

    assert!(f.mute(false, true));
    assert!(!f.is_muted());
}

// forwarder_test.go:81-98, TestForwarderLayersAudio
#[test]
fn forwarder_layers_audio() {
    let mut f = opus();

    assert_eq!(f.max_layer(), INVALID_LAYER);

    assert_eq!(f.current_layer(), INVALID_LAYER);
    assert_eq!(f.target_layer(), INVALID_LAYER);

    assert_eq!(f.set_max_spatial_layer(1), Ok((false, INVALID_LAYER)));

    assert_eq!(f.set_max_temporal_layer(1), (false, INVALID_LAYER));

    assert_eq!(f.max_layer(), INVALID_LAYER);
}

// forwarder_test.go:111-156, TestForwarderLayersVideo
#[test]
fn forwarder_layers_video() {
    let mut f = vp8();

    assert_eq!(
        f.max_layer(),
        layer(INVALID_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL)
    );

    assert_eq!(f.current_layer(), INVALID_LAYER);
    assert_eq!(f.target_layer(), INVALID_LAYER);

    assert_eq!(
        f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL),
        Ok((
            true,
            layer(DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL)
        ))
    );

    let expected = layer(DEFAULT_MAX_LAYER_SPATIAL - 1, DEFAULT_MAX_LAYER_TEMPORAL);
    assert_eq!(
        f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL - 1),
        Ok((true, expected))
    );
    assert_eq!(f.max_layer(), expected);

    f.vls.set_current(layer(0, 1));
    assert_eq!(
        f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL - 1),
        Ok((false, expected))
    );
    assert_eq!(f.max_layer(), expected);

    assert_eq!(
        f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL),
        (false, expected)
    );

    let expected = layer(
        DEFAULT_MAX_LAYER_SPATIAL - 1,
        DEFAULT_MAX_LAYER_TEMPORAL - 1,
    );
    assert_eq!(
        f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL - 1),
        (true, expected)
    );
    assert_eq!(f.max_layer(), expected);
}

// forwarder_test.go:158-489, TestForwarderAllocateOptimal
#[test]
fn forwarder_allocate_optimal() {
    let mut f = vp8();
    let bitrates = GAPS;

    // invalid max layers
    f.vls.set_max(INVALID_LAYER);
    let nothing = VideoAllocation {
        pause_reason: VideoPauseReason::FeedDry,
        bitrates,
        target_layer: INVALID_LAYER,
        request_layer_spatial: INVALID_LAYER_SPATIAL,
        max_layer: INVALID_LAYER,
        ..VideoAllocation::default()
    };
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(&f, result.unwrap(), nothing);

    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);

    // should still have target at buffer.InvalidLayer until max publisher layer is available
    let nothing = VideoAllocation {
        max_layer: DEFAULT_MAX_LAYER,
        ..nothing
    };
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(&f, result.unwrap(), nothing);

    f.set_max_published_layer(DEFAULT_MAX_LAYER_SPATIAL, NOW);

    // muted should not consume any bandwidth
    f.mute(true, true);
    disable(&mut f);
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            pause_reason: VideoPauseReason::Muted,
            ..nothing
        },
    );

    f.mute(false, true);

    // pub muted should not consume any bandwidth
    f.pub_mute(true);
    disable(&mut f);
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            pause_reason: VideoPauseReason::PubMuted,
            ..nothing
        },
    );

    f.pub_mute(false);

    // when max layers changes, target is opportunistic, but requested spatial layer should be at max
    f.set_max_temporal_layer_seen(DEFAULT_MAX_LAYER_TEMPORAL);
    f.vls.set_max(layer(1, 3));
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_requested: bitrates[2][1],
            bandwidth_delta: bitrates[2][1],
            bandwidth_needed: bitrates[1][3],
            bitrates,
            target_layer: DEFAULT_MAX_LAYER,
            request_layer_spatial: 1,
            max_layer: layer(1, 3),
            distance_to_desired: -1.0,
            ..VideoAllocation::default()
        },
    );

    // reset max layers for rest of the tests below
    f.vls.set_max(DEFAULT_MAX_LAYER);

    // when feed is dry and current is not valid, should set up for opportunistic forwarding
    // NOTE: feed is dry due to availableLayers = nil, some valid bitrates may be passed in here for testing purposes only
    disable(&mut f);
    let opportunistic = VideoAllocation {
        bandwidth_requested: bitrates[2][1],
        bandwidth_delta: 0,
        bandwidth_needed: bitrates[2][1],
        bitrates,
        target_layer: DEFAULT_MAX_LAYER,
        request_layer_spatial: DEFAULT_MAX_LAYER_SPATIAL,
        max_layer: DEFAULT_MAX_LAYER,
        distance_to_desired: -0.5,
        ..VideoAllocation::default()
    };
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(&f, result.unwrap(), opportunistic);

    f.vls.set_target(layer(0, 0)); // set to valid to trigger paths in tests below
    f.vls.set_current(layer(0, 3)); // set to valid to trigger paths in tests below

    // when feed is dry and current is valid, should stay at current
    let result = f.allocate_optimal(&[], &EMPTY, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            pause_reason: VideoPauseReason::FeedDry,
            bandwidth_delta: -bitrates[2][1],
            target_layer: layer(0, 3),
            request_layer_spatial: 0,
            max_layer: DEFAULT_MAX_LAYER,
            distance_to_desired: -0.75,
            ..VideoAllocation::default()
        },
    );

    f.vls.set_current(INVALID_LAYER);

    // opportunistic target if feed is not dry and current is not valid, i. e. not forwarding
    let result = f.allocate_optimal(&[0, 1], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_delta: bitrates[2][1],
            request_layer_spatial: 1,
            ..opportunistic
        },
    );

    // when holding in above scenario, should choose the lowest available layer
    let result = f.allocate_optimal(&[1, 2], &bitrates, true, true, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_requested: bitrates[1][0],
            bandwidth_delta: bitrates[1][0] - bitrates[2][1],
            target_layer: layer(1, 0),
            request_layer_spatial: 1,
            distance_to_desired: 1.25,
            ..opportunistic
        },
    );

    // opportunistic target if feed is dry and current is not valid, i. e. not forwarding
    let result = f.allocate_optimal(&[], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_delta: bitrates[2][1] - bitrates[1][0],
            request_layer_spatial: 2,
            ..opportunistic
        },
    );

    // when holding in above scenario, should choose layer 0
    let result = f.allocate_optimal(&[], &bitrates, true, true, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_requested: bitrates[0][0],
            bandwidth_delta: bitrates[0][0] - bitrates[2][1],
            target_layer: layer(0, 0),
            request_layer_spatial: 0,
            distance_to_desired: 2.25,
            ..opportunistic
        },
    );

    // if feed is not dry and current is not locked, should be opportunistic (with and without overshoot)
    f.vls.set_target(INVALID_LAYER);
    let result = f.allocate_optimal(&[0, 1], &EMPTY, false, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            pause_reason: VideoPauseReason::FeedDry,
            bandwidth_delta: -bitrates[0][0],
            target_layer: DEFAULT_MAX_LAYER,
            request_layer_spatial: 1,
            max_layer: DEFAULT_MAX_LAYER,
            distance_to_desired: -1.0,
            ..VideoAllocation::default()
        },
    );

    f.vls.set_target(INVALID_LAYER);
    let result = f.allocate_optimal(&[0, 1], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_delta: bitrates[2][1],
            request_layer_spatial: 1,
            ..opportunistic
        },
    );

    // switches request layer to highest available if feed is not dry and current is valid and current is not available
    f.vls.set_current(layer(0, 1));
    let result = f.allocate_optimal(&[1], &bitrates, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_requested: bitrates[1][3],
            bandwidth_delta: bitrates[1][3] - bitrates[2][1],
            target_layer: layer(1, DEFAULT_MAX_LAYER_TEMPORAL),
            request_layer_spatial: 1,
            distance_to_desired: 0.5,
            ..opportunistic
        },
    );

    // when holding in above scenario, should switch to lowest available layer
    let result = f.allocate_optimal(&[0, 1], &bitrates, true, true, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_requested: bitrates[0][0],
            bandwidth_delta: bitrates[0][0] - bitrates[1][3],
            target_layer: layer(0, 0),
            request_layer_spatial: 0,
            distance_to_desired: 2.25,
            ..opportunistic
        },
    );

    // stays the same if feed is not dry and current is valid, available and locked
    f.vls.set_max(layer(0, 1));
    f.vls.set_current(layer(0, 1));
    f.vls.set_request_spatial(0);
    let result = f.allocate_optimal(&[0], &EMPTY, true, false, NOW);
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            pause_reason: VideoPauseReason::FeedDry,
            bandwidth_delta: -bitrates[0][0],
            target_layer: layer(0, 1),
            request_layer_spatial: 0,
            max_layer: layer(0, 1),
            distance_to_desired: 0.0,
            ..VideoAllocation::default()
        },
    );
}

// forwarder_test.go:491-712, TestForwarderProvisionalAllocate
#[test]
fn forwarder_provisional_allocate() {
    let mut f = vp8_all_layers();

    // Reset to invalid layers for testing allocation from scratch
    disable(&mut f);

    let bitrates = FULL;
    let all = bitrates[2][3];

    f.provisional_allocate_prepare(&[], &bitrates);

    assert_eq!(
        f.provisional_allocate(all, layer(0, 0), true, false),
        Ok((true, bitrates[0][0]))
    );
    assert_eq!(
        f.provisional_allocate(all, layer(2, 3), true, false),
        Ok((true, bitrates[2][3] - bitrates[0][0]))
    );
    assert_eq!(
        f.provisional_allocate(all, layer(0, 3), true, false),
        Ok((true, bitrates[0][3] - bitrates[2][3]))
    );
    assert_eq!(
        f.provisional_allocate(all, layer(1, 2), true, false),
        Ok((true, bitrates[1][2] - bitrates[0][3]))
    );

    // available not enough to reach (2, 2), allocating at (2, 2) should not succeed
    assert_eq!(
        f.provisional_allocate(
            bitrates[2][2] - bitrates[1][2] - 1,
            layer(2, 2),
            true,
            false
        ),
        Ok((false, 0))
    );

    // committing should set target to (1, 2)
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            is_deficient: true,
            bandwidth_requested: bitrates[1][2],
            bandwidth_delta: bitrates[1][2],
            bandwidth_needed: bitrates[2][3],
            bitrates,
            target_layer: layer(1, 2),
            request_layer_spatial: 1,
            max_layer: DEFAULT_MAX_LAYER,
            distance_to_desired: 1.25,
            ..VideoAllocation::default()
        },
    );

    // when nothing fits and pausing disallowed, should allocate (0, 0)
    f.vls.set_target(INVALID_LAYER);
    f.provisional_allocate_prepare(&[], &bitrates);
    assert_eq!(
        f.provisional_allocate(0, layer(0, 0), false, false),
        Ok((true, 1))
    );

    // committing should set target to (0, 0)
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            is_deficient: true,
            bandwidth_requested: bitrates[0][0],
            bandwidth_delta: bitrates[0][0] - bitrates[1][2],
            bandwidth_needed: bitrates[2][3],
            bitrates,
            target_layer: layer(0, 0),
            request_layer_spatial: 0,
            max_layer: DEFAULT_MAX_LAYER,
            distance_to_desired: 2.75,
            ..VideoAllocation::default()
        },
    );

    //
    // Test allowOvershoot.
    // Max spatial set to 0 and layer 0 bit rates are not available.
    //
    f.set_max_spatial_layer(0).unwrap();
    let bitrates = [[0; 4], FULL[1], FULL[2]];

    f.provisional_allocate_prepare(&[], &bitrates);

    assert_eq!(
        f.provisional_allocate(all, layer(0, 0), false, true),
        Ok((false, 0))
    );

    // overshoot should succeed
    assert_eq!(
        f.provisional_allocate(all, layer(2, 3), false, true),
        Ok((true, bitrates[2][3]))
    );

    // overshoot should succeed - this should win as this is lesser overshoot
    assert_eq!(
        f.provisional_allocate(all, layer(1, 3), false, true),
        Ok((true, bitrates[1][3] - bitrates[2][3]))
    );

    // committing should set target to (1, 3)
    let max_layer = layer(0, 3);
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_requested: bitrates[1][3],
            bandwidth_delta: bitrates[1][3] - 1, // 1 is the last allocation bandwidth requested
            bitrates,
            target_layer: layer(1, 3),
            request_layer_spatial: 1,
            max_layer,
            distance_to_desired: -1.75,
            ..VideoAllocation::default()
        },
    );

    //
    // Even if overshoot is allowed, but if higher layers do not have bit rates, should continue with current layer.
    //
    f.vls.set_current(layer(0, 2));
    f.provisional_allocate_prepare(&[], &EMPTY);

    // all the provisional allocations should not succeed because the feed is dry
    for wanted in [layer(0, 0), layer(2, 3), layer(1, 3)] {
        assert_eq!(
            f.provisional_allocate(EMPTY[2][3], wanted, false, true),
            Ok((false, 0))
        );
    }

    // committing should set target to (0, 2), i. e. leave it at current for opportunistic forwarding
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            pause_reason: VideoPauseReason::FeedDry,
            bandwidth_delta: -8, // 8 is the last allocation bandwidth requested
            target_layer: layer(0, 2),
            request_layer_spatial: 0,
            max_layer,
            distance_to_desired: 1.0,
            ..VideoAllocation::default()
        },
    );

    //
    // Same case as above, but current is above max, so target should go to invalid
    //
    f.vls.set_current(layer(1, 2));
    f.provisional_allocate_prepare(&[], &EMPTY);

    // all the provisional allocations below should not succeed because the feed is dry
    for wanted in [layer(0, 0), layer(2, 3), layer(1, 3)] {
        assert_eq!(
            f.provisional_allocate(EMPTY[2][3], wanted, false, true),
            Ok((false, 0))
        );
    }

    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            pause_reason: VideoPauseReason::FeedDry,
            target_layer: INVALID_LAYER,
            request_layer_spatial: INVALID_LAYER_SPATIAL,
            max_layer,
            distance_to_desired: 1.0,
            ..VideoAllocation::default()
        },
    );
    assert_eq!(f.current_layer(), INVALID_LAYER);
}

// forwarder_test.go:714-754, TestForwarderProvisionalAllocateMute
#[test]
fn forwarder_provisional_allocate_mute() {
    let mut f = vp8();
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);

    // Reset to invalid layers for testing muted state
    disable(&mut f);

    let bitrates = FULL;

    f.mute(true, true);
    f.provisional_allocate_prepare(&[], &bitrates);

    assert_eq!(
        f.provisional_allocate(bitrates[2][3], layer(0, 0), true, false),
        Ok((false, 0))
    );
    assert_eq!(
        f.provisional_allocate(bitrates[2][3], layer(1, 2), true, true),
        Ok((false, 0))
    );

    // committing should set target to buffer.InvalidLayer as track is muted
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            pause_reason: VideoPauseReason::Muted,
            bitrates,
            target_layer: INVALID_LAYER,
            request_layer_spatial: INVALID_LAYER_SPATIAL,
            max_layer: DEFAULT_MAX_LAYER,
            ..VideoAllocation::default()
        },
    );
}

// forwarder_test.go:995-1219, TestForwarderAllocateNextHigher
#[test]
fn forwarder_allocate_next_higher() {
    const PLENTY: i64 = 100_000_000;

    let mut f = opus();
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);
    f.set_max_published_layer(DEFAULT_MAX_LAYER_SPATIAL, NOW);

    let bitrates = GAPS;

    // no layer for audio
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[], &bitrates, false),
        Ok((VIDEO_ALLOCATION_DEFAULT, false))
    );

    let mut f = vp8_all_layers();

    // when not in deficient state, does not boost
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[], &bitrates, false),
        Ok((VIDEO_ALLOCATION_DEFAULT, false))
    );

    // if layers have not caught up, should not allocate next layer even if deficient
    f.vls.set_target(layer(0, 0));
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[], &bitrates, false),
        Ok((VIDEO_ALLOCATION_DEFAULT, false))
    );

    f.last_allocation.is_deficient = true;
    f.vls.set_current(layer(0, 0));

    // move from (0, 0) -> (0, 1), i.e. a higher temporal layer is available in the same spatial layer
    let expected = VideoAllocation {
        is_deficient: true,
        bandwidth_requested: 3,
        bandwidth_delta: 1,
        bandwidth_needed: bitrates[2][1],
        bitrates,
        target_layer: layer(0, 1),
        request_layer_spatial: 0,
        max_layer: DEFAULT_MAX_LAYER,
        distance_to_desired: 2.0,
        ..VideoAllocation::default()
    };
    let (result, boosted) = f
        .allocate_next_higher(PLENTY, &[], &bitrates, false)
        .unwrap();
    assert_allocation(&f, result, expected);
    assert!(boosted);

    // empty bitrates cannot increase layer, i. e. last allocation is left unchanged
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[], &EMPTY, false),
        Ok((expected, false))
    );

    // move from (0, 1) -> (1, 0), i.e. a higher spatial layer is available
    f.vls.set_current(layer(f.vls.get_current().spatial, 1));
    let (result, boosted) = f
        .allocate_next_higher(PLENTY, &[], &bitrates, false)
        .unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_requested: 4,
            target_layer: layer(1, 0),
            request_layer_spatial: 1,
            distance_to_desired: 1.25,
            ..expected
        },
    );
    assert!(boosted);

    // next higher, move from (1, 0) -> (1, 3), still deficient though
    f.vls.set_current(layer(1, 0));
    let (result, boosted) = f
        .allocate_next_higher(PLENTY, &[], &bitrates, false)
        .unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_requested: 5,
            target_layer: layer(1, 3),
            request_layer_spatial: 1,
            distance_to_desired: 0.5,
            ..expected
        },
    );
    assert!(boosted);

    // next higher, move from (1, 3) -> (2, 1), optimal allocation
    f.vls.set_current(layer(f.vls.get_current().spatial, 3));
    let optimal = VideoAllocation {
        is_deficient: false,
        bandwidth_requested: 7,
        bandwidth_delta: 2,
        target_layer: layer(2, 1),
        request_layer_spatial: 2,
        distance_to_desired: 0.0,
        ..expected
    };
    let (result, boosted) = f
        .allocate_next_higher(PLENTY, &[], &bitrates, false)
        .unwrap();
    assert_allocation(&f, result, optimal);
    assert!(boosted);

    // ask again, should return not boosted as there is no room to go higher
    f.vls.set_current(layer(2, 1));
    let (result, boosted) = f
        .allocate_next_higher(PLENTY, &[], &bitrates, false)
        .unwrap();
    assert_allocation(&f, result, optimal);
    assert!(!boosted);

    // turn off everything, allocating next layer should result in streaming lowest layers
    disable(&mut f);
    f.last_allocation.is_deficient = true;
    f.last_allocation.bandwidth_requested = 0;

    let lowest = VideoAllocation {
        bandwidth_requested: 2,
        bandwidth_delta: 2,
        target_layer: layer(0, 0),
        request_layer_spatial: 0,
        distance_to_desired: 2.25,
        ..expected
    };
    let (result, boosted) = f
        .allocate_next_higher(PLENTY, &[], &bitrates, false)
        .unwrap();
    assert_allocation(&f, result, lowest);
    assert!(boosted);

    // no new available capacity cannot bump up layer
    let (result, boosted) = f.allocate_next_higher(0, &[], &bitrates, false).unwrap();
    assert_allocation(&f, result, lowest);
    assert!(!boosted);

    // test allowOvershoot
    f.set_max_spatial_layer(0).unwrap();

    let bitrates = [[0; 4], FULL[1], FULL[2]];

    f.vls.set_current(f.vls.get_target());

    // overshoot should return (1, 0) even if there is not enough capacity
    let (result, boosted) = f
        .allocate_next_higher(bitrates[1][0] - 1, &[], &bitrates, true)
        .unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_requested: bitrates[1][0],
            bandwidth_delta: bitrates[1][0],
            bitrates,
            target_layer: layer(1, 0),
            request_layer_spatial: 1,
            max_layer: layer(0, DEFAULT_MAX_LAYER_TEMPORAL),
            distance_to_desired: -1.0,
            ..VideoAllocation::default()
        },
    );
    assert!(boosted);
}

// forwarder_test.go:1221-1255, TestForwarderPause
#[test]
fn forwarder_pause() {
    let mut f = vp8_all_layers();
    let bitrates = FULL;

    f.provisional_allocate_prepare(&[], &bitrates);
    f.provisional_allocate(bitrates[2][3], layer(0, 0), true, false)
        .unwrap();
    // should have set target at (0, 0)
    f.provisional_allocate_commit().unwrap();

    let result = f.pause(&[], &bitrates).unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            pause_reason: VideoPauseReason::Bandwidth,
            is_deficient: true,
            bandwidth_requested: 0,
            bandwidth_delta: -bitrates[0][0],
            bandwidth_needed: bitrates[2][3],
            bitrates,
            target_layer: INVALID_LAYER,
            request_layer_spatial: INVALID_LAYER_SPATIAL,
            max_layer: DEFAULT_MAX_LAYER,
            distance_to_desired: 3.75,
        },
    );
}

// forwarder_test.go:1257-1289, TestForwarderPauseMute
#[test]
fn forwarder_pause_mute() {
    let mut f = vp8();
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);
    f.set_max_published_layer(DEFAULT_MAX_LAYER_SPATIAL, NOW);

    let bitrates = FULL;

    f.provisional_allocate_prepare(&[], &bitrates);
    f.provisional_allocate(bitrates[2][3], layer(0, 0), true, true)
        .unwrap();
    // should have set target at (0, 0)
    f.provisional_allocate_commit().unwrap();

    f.mute(true, true);
    let result = f.pause(&[], &bitrates).unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            pause_reason: VideoPauseReason::Muted,
            bandwidth_delta: -bitrates[0][0],
            bitrates,
            target_layer: INVALID_LAYER,
            request_layer_spatial: INVALID_LAYER_SPATIAL,
            max_layer: DEFAULT_MAX_LAYER,
            ..VideoAllocation::default()
        },
    );
}

// forwarder_test.go:2587-2626, TestForwarderInitialAcquisitionGrace
#[test]
fn forwarder_initial_acquisition_grace() {
    let mut f = vp8();

    // subscriber requested the top spatial layer
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);
    f.set_max_temporal_layer_seen(DEFAULT_MAX_LAYER_TEMPORAL);

    // subscriber-first: only layer 1 has been seen so far and nothing is being forwarded yet
    // (current invalid). this arms the initial-acquisition grace.
    assert!(f.set_max_published_layer(1, NOW));
    assert!(f.within_acquire_grace_locked(NOW));

    // during the grace, the target aims straight at the requested layer (2) and requests a key
    // frame for it, even though only layer 1 has been seen - so acquisition does not ramp up
    // gradually as higher layers are detected
    let alloc = f
        .allocate_optimal(&[0, 1], &GAPS, false, false, NOW)
        .unwrap();
    assert_eq!(alloc.target_layer.spatial, 2);
    assert_eq!(alloc.request_layer_spatial, 2);

    // force the grace to expire while still not streaming: must signal that a re-allocation is
    // needed so the target can fall back
    f.acquire_deadline = 1; // a deadline far in the past
    assert!(f.maybe_expire_acquire_grace(NOW));
    assert!(!f.maybe_expire_acquire_grace(NOW)); // only fires once

    // after the grace, the target falls back to the highest layer actually seen (1) instead of
    // stalling while waiting for a requested layer that never showed up
    let alloc = f
        .allocate_optimal(&[0, 1], &GAPS, false, false, NOW)
        .unwrap();
    assert_eq!(alloc.target_layer.spatial, 1);
    assert_eq!(alloc.request_layer_spatial, 1);
}

// forwarder_test.go:2703-2722, TestForwarderNeedsPeriodicSyncCheck, without its two parts on the
// dependency descriptor
#[test]
fn forwarder_needs_periodic_sync_check() {
    let mut f = vp8();
    assert!(!f.needs_periodic_sync_check());

    // a new max published layer before any layer is forwarded arms the acquisition grace
    assert!(f.set_max_published_layer(1, NOW));
    assert!(f.needs_periodic_sync_check());
}
