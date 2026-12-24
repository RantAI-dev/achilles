//! Translated from `pkg/sfu/forwarder_test.go`, lines 756 to 993, in its order.
#![allow(clippy::unwrap_used, reason = "tests")]

use super::forwarder_tests::{EMPTY, FULL, assert_allocation, disable, layer, vp8, vp8_all_layers};
use super::{VideoAllocation, VideoTransition};
use crate::buffer::{
    DEFAULT_MAX_LAYER, DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER,
};

// forwarder_test.go:756-966, TestForwarderProvisionalAllocateGetCooperativeTransition
#[test]
fn forwarder_provisional_allocate_get_cooperative_transition() {
    let mut f = vp8_all_layers();

    // Reset to invalid layers for testing cooperative transition from scratch
    disable(&mut f);

    let available_layers = [0, 1, 2];
    let bitrates = [FULL[0], FULL[1], [9, 10, 0, 0]];

    f.provisional_allocate_prepare(&available_layers, &bitrates);

    // from scratch (buffer.InvalidLayer) should give back layer (0, 0)
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(false),
        Ok((
            VideoTransition {
                from: INVALID_LAYER,
                to: layer(0, 0),
                bandwidth_delta: 1,
            },
            available_layers.to_vec(),
            bitrates
        ))
    );

    // committing should set target to (0, 0)
    let expected = VideoAllocation {
        is_deficient: true,
        bandwidth_requested: 1,
        bandwidth_delta: 1,
        bandwidth_needed: bitrates[2][1],
        bitrates,
        target_layer: layer(0, 0),
        request_layer_spatial: 0,
        max_layer: DEFAULT_MAX_LAYER,
        distance_to_desired: 2.25,
        ..VideoAllocation::default()
    };
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(&f, result, expected);

    // a higher target that is already streaming, just maintain it
    f.vls.set_target(layer(2, 1));
    f.last_allocation.bandwidth_requested = 10;
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(false),
        Ok((
            VideoTransition {
                from: layer(2, 1),
                to: layer(2, 1),
                bandwidth_delta: 0,
            },
            available_layers.to_vec(),
            bitrates
        ))
    );

    // committing should set target to (2, 1)
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            is_deficient: false,
            bandwidth_requested: 10,
            bandwidth_delta: 0,
            target_layer: layer(2, 1),
            request_layer_spatial: 2,
            distance_to_desired: 0.0,
            ..expected
        },
    );

    // from a target that has become unavailable, should switch to lower available layer
    f.vls.set_target(layer(2, 2));
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(false),
        Ok((
            VideoTransition {
                from: layer(2, 2),
                to: layer(2, 1),
                bandwidth_delta: 0,
            },
            available_layers.to_vec(),
            bitrates
        ))
    );

    f.provisional_allocate_commit().unwrap();

    // mute
    f.mute(true, true);
    f.provisional_allocate_prepare(&available_layers, &bitrates);

    // mute should send target to buffer.InvalidLayer
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(false),
        Ok((
            VideoTransition {
                from: layer(2, 1),
                to: INVALID_LAYER,
                bandwidth_delta: -10,
            },
            available_layers.to_vec(),
            bitrates
        ))
    );

    f.provisional_allocate_commit().unwrap();

    //
    // Test allowOvershoot
    //
    f.mute(false, true);
    f.set_max_spatial_layer(0).unwrap();

    let available_layers = [1, 2];
    let bitrates = [[0; 4], FULL[1], [9, 10, 0, 0]];

    f.vls.set_target(INVALID_LAYER);
    f.provisional_allocate_prepare(&available_layers, &bitrates);

    // from scratch (buffer.InvalidLayer) should go to a layer past maximum as overshoot is allowed
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(true),
        Ok((
            VideoTransition {
                from: INVALID_LAYER,
                to: layer(1, 0),
                bandwidth_delta: 5,
            },
            available_layers.to_vec(),
            bitrates
        ))
    );

    // committing should set target to (1, 0)
    let max_layer = layer(0, DEFAULT_MAX_LAYER_TEMPORAL);
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_requested: 5,
            bandwidth_delta: 5,
            bitrates,
            target_layer: layer(1, 0),
            request_layer_spatial: 1,
            max_layer,
            distance_to_desired: -1.0,
            ..VideoAllocation::default()
        },
    );

    //
    // Test continuing at current layers when feed is dry
    //
    f.vls.set_current(layer(0, 2));
    f.vls.set_target(INVALID_LAYER);
    f.provisional_allocate_prepare(&[], &EMPTY);

    // from scratch (buffer.InvalidLayer) should go to current layer
    // NOTE: targetLayer is set to buffer.InvalidLayer for testing, but in practice current layers valid and target layers invalid should not happen
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(true),
        Ok((
            VideoTransition {
                from: INVALID_LAYER,
                to: layer(0, 2),
                bandwidth_delta: -5, // 5 was the bandwidth needed for the last allocation
            },
            vec![],
            EMPTY
        ))
    );

    // committing should set target to (0, 2)
    let expected = VideoAllocation {
        bandwidth_delta: -5,
        target_layer: layer(0, 2),
        request_layer_spatial: 0,
        max_layer,
        distance_to_desired: -0.5,
        ..VideoAllocation::default()
    };
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(&f, result, expected);

    // committing should set target to current layers to enable opportunistic forwarding
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_delta: 0,
            ..expected
        },
    );
}

// forwarder_test.go:968-993, TestForwarderProvisionalAllocateGetBestWeightedTransition
#[test]
fn forwarder_provisional_allocate_get_best_weighted_transition() {
    let mut f = vp8();
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);

    let available_layers = [0, 1, 2];
    let bitrates = FULL;

    f.provisional_allocate_prepare(&available_layers, &bitrates);

    f.vls.set_target(layer(2, 2));
    f.last_allocation.bandwidth_requested = bitrates[2][2];
    assert_eq!(
        f.provisional_allocate_get_best_weighted_transition(),
        Ok((
            VideoTransition {
                from: f.target_layer(),
                to: layer(2, 0),
                bandwidth_delta: -2,
            },
            available_layers.to_vec(),
            bitrates
        ))
    );
}
