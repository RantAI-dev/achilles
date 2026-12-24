//! Ours, not translated: each expected value is worked out from the Go source named beside it.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    clippy::cast_sign_loss,
    reason = "tests"
)]

use super::forwarder_tests::{
    EMPTY, FULL, GAPS, NOW, assert_allocation, layer, opus, vp8, vp8_all_layers,
};
use super::{
    ForwardError, Forwarder, ForwarderConfig, Kind, Mime, RefInfo, SenderReport,
    VIDEO_ALLOCATION_DEFAULT, VideoAllocation, VideoLayerMode, VideoPauseReason, VideoTransition,
};
use crate::bitrates::Bitrates;
use crate::buffer::{DEFAULT_MAX_LAYER, INVALID_LAYER, VideoLayer};

pub(super) const PLENTY: i64 = 100_000_000;
/// Only the lowest layer sends.
const LOWEST_ONLY: Bitrates = [[100, 0, 0, 0], [0; 4], [0; 4]];

fn every_layer() -> impl Iterator<Item = VideoLayer> {
    (0..3).flat_map(|s| (0..4).map(move |t| layer(s, t)))
}

fn at(brs: &Bitrates, layer: VideoLayer) -> i64 {
    brs[layer.spatial as usize][layer.temporal as usize]
}

/// Streams this layer and wants more.
pub(super) fn deficient_at(target: VideoLayer) -> Forwarder {
    let mut f = vp8_all_layers();
    f.vls.set_target(target);
    f.vls.set_current(target);
    f.last_allocation.is_deficient = true;
    f
}

#[test]
fn every_pause_reason_comes_out_of_pause_and_none_out_of_an_allocation() {
    // forwarder.go:1732-1745 and 936-951
    let reason = |change: fn(&mut Forwarder), brs: &Bitrates| {
        let mut f = vp8_all_layers();
        change(&mut f);
        let alloc = f.pause(&[0, 1, 2], brs).unwrap();
        assert_eq!(f.pause_reason(), alloc.pause_reason);
        assert_eq!(f.is_deficient(), alloc.is_deficient);
        (alloc.pause_reason, alloc.is_deficient)
    };
    let mute = |f: &mut Forwarder| {
        f.mute(true, true);
    };
    let pub_mute = |f: &mut Forwarder| {
        f.pub_mute(true);
    };
    // the subscriber's mute is named first when both are on
    let both = |f: &mut Forwarder| {
        f.mute(true, true);
        f.pub_mute(true);
    };
    assert_eq!(reason(mute, &FULL), (VideoPauseReason::Muted, false));
    assert_eq!(reason(pub_mute, &FULL), (VideoPauseReason::PubMuted, false));
    assert_eq!(reason(both, &FULL), (VideoPauseReason::Muted, false));
    assert_eq!(reason(|_| {}, &EMPTY), (VideoPauseReason::FeedDry, false));
    assert_eq!(reason(|_| {}, &FULL), (VideoPauseReason::Bandwidth, true));

    let mut f = vp8_all_layers();
    let alloc = f.allocate_optimal(&[], &FULL, false, false, NOW).unwrap();
    assert_eq!(alloc.pause_reason, VideoPauseReason::None);
}

#[test]
fn a_layer_that_is_not_there_has_bitrate_0_in_provisional_allocate() {
    // forwarder.go:1165-1168
    let mut f = vp8_all_layers();
    f.provisional_allocate_prepare(&[0, 1, 2], &LOWEST_ONLY);
    for allow_pause in [false, true] {
        for wanted in every_layer().skip(1) {
            assert_eq!(
                f.provisional_allocate(PLENTY, wanted, allow_pause, true),
                Ok((false, 0)),
                "{wanted}"
            );
        }
    }
    assert_eq!(
        f.provisional_allocate(PLENTY, layer(0, 0), true, false),
        Ok((true, 100))
    );
}

#[test]
fn a_layer_that_is_not_there_has_bitrate_0_in_allocate_optimal() {
    // forwarder.go:955-960 and 1101-1107
    let mut f = vp8_all_layers();
    let expected = VideoAllocation {
        bandwidth_requested: 100,
        bandwidth_delta: 100,
        bandwidth_needed: 100,
        bitrates: LOWEST_ONLY,
        target_layer: layer(2, 3),
        request_layer_spatial: 2,
        max_layer: DEFAULT_MAX_LAYER,
        distance_to_desired: -0.75,
        ..VideoAllocation::default()
    };
    let result = f.allocate_optimal(&[0, 1, 2], &LOWEST_ONLY, false, false, NOW);
    // layers 1 and 2 are announced without a bitrate, so the highest of them is the one wanted
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            distance_to_desired: 0.0,
            ..expected
        },
    );

    let result = f.allocate_optimal(&[], &LOWEST_ONLY, false, false, NOW);
    // target 2/3 has no bitrate, so the last request of 100 stands for it
    assert_allocation(
        &f,
        result.unwrap(),
        VideoAllocation {
            bandwidth_delta: 0,
            distance_to_desired: -2.75,
            ..expected
        },
    );

    let result = f.allocate_optimal(&[0, 1, 2], &EMPTY, false, false, NOW);
    let result = result.unwrap();
    assert_eq!(result.pause_reason, VideoPauseReason::FeedDry);
    assert_eq!(
        (result.bandwidth_requested, result.bandwidth_needed),
        (0, 0)
    );
}

#[test]
fn without_allow_pause_a_video_that_does_not_fit_gets_the_lowest_layer_it_is_offered() {
    // forwarder.go:1190-1193, the capacity is below the lowest layer's bitrate
    let mut f = vp8_all_layers();
    f.provisional_allocate_prepare(&[0, 1, 2], &FULL);
    assert_eq!(
        f.provisional_allocate(0, layer(1, 0), false, false),
        Ok((true, 5))
    );
    assert_eq!(
        f.provisional_allocate(0, layer(1, 2), false, false),
        Ok((false, 0))
    );
    assert_eq!(
        f.provisional_allocate(0, layer(0, 0), false, false),
        Ok((true, -4))
    );
    assert_eq!(
        f.provisional_allocate(0, layer(0, 1), false, false),
        Ok((false, 0))
    );
    let alloc = f.provisional_allocate_commit().unwrap();
    assert_eq!(alloc.target_layer, layer(0, 0));
    assert_eq!(alloc.pause_reason, VideoPauseReason::None);
    assert!(alloc.is_deficient);
}

#[test]
fn with_allow_pause_a_video_that_does_not_fit_is_paused() {
    // forwarder.go:1190-1195 and 1500-1502
    let mut f = vp8_all_layers();
    f.provisional_allocate_prepare(&[0, 1, 2], &FULL);
    for wanted in every_layer() {
        assert_eq!(
            f.provisional_allocate(0, wanted, true, false),
            Ok((false, 0)),
            "{wanted}"
        );
    }
    let alloc = f.provisional_allocate_commit().unwrap();
    assert_eq!(alloc.target_layer, INVALID_LAYER);
    assert_eq!(alloc.pause_reason, VideoPauseReason::Bandwidth);
    assert!(alloc.is_deficient);
}

#[test]
fn a_layer_fits_up_to_its_bitrate_exactly() {
    // forwarder.go:1176
    for (capacity, fits) in [(11, false), (12, true)] {
        let mut f = vp8_all_layers();
        f.provisional_allocate_prepare(&[], &FULL);
        let taken = f.provisional_allocate(capacity, layer(2, 3), true, false);
        assert_eq!(taken, Ok((fits, if fits { 12 } else { 0 })));
    }
}

#[test]
fn a_bitrate_of_0_at_any_position_is_passed_over() {
    for missing in every_layer() {
        let mut brs = FULL;
        brs[missing.spatial as usize][missing.temporal as usize] = 0;

        // forwarder.go:2529-2537, the next lower layer with the same or a lower temporal layer
        let mut f = vp8_all_layers();
        f.vls.set_max(missing);
        let next_lower = match (missing.spatial, missing.temporal) {
            (0, 0) => 0,
            (_, 0) => at(&FULL, missing) - 4,
            _ => at(&FULL, missing) - 1,
        };
        assert_eq!(
            f.get_optimal_bandwidth_needed(&brs),
            Ok(next_lower),
            "{missing}"
        );

        // forwarder.go:2548-2552, the last request stands for it
        f.vls.set_target(missing);
        f.last_allocation.bandwidth_requested = 77;
        assert_eq!(f.bandwidth_requested(&brs), Ok(77), "{missing}");
        assert_eq!(f.bandwidth_requested(&FULL), Ok(at(&FULL, missing)));

        // forwarder.go:1166
        f.provisional_allocate_prepare(&[], &brs);
        assert_eq!(
            f.provisional_allocate(PLENTY, missing, false, true),
            Ok((false, 0)),
            "{missing}"
        );
    }
}

#[test]
fn available_layers_with_gaps_decide_the_switch() {
    // forwarder.go:1016-1067, streaming layer 1 as asked for
    let allocate = |max: VideoLayer, available: &[i32], overshoot: bool, hold: bool| {
        let mut f = vp8_all_layers();
        f.vls.set_max(max);
        f.vls.set_current(layer(1, 3));
        f.vls.set_target(layer(1, 3));
        f.vls.set_request_spatial(1);
        let alloc = f
            .allocate_optimal(available, &FULL, overshoot, hold, NOW)
            .unwrap();
        assert_eq!(alloc.request_layer_spatial, alloc.target_layer.spatial);
        alloc.target_layer
    };
    let max = DEFAULT_MAX_LAYER;
    assert_eq!(allocate(max, &[0, 2], false, false), layer(2, 3));
    assert_eq!(allocate(max, &[2, 0], false, true), layer(0, 0));
    // the subscriber may have layer 1, so 2 counts only as an overshoot
    let max = layer(1, 3);
    assert_eq!(allocate(max, &[0, 2], true, false), layer(0, 3));
    assert_eq!(allocate(max, &[2], true, false), layer(2, 3));
    assert_eq!(allocate(max, &[2], false, false), layer(1, 3));
    assert_eq!(allocate(max, &[], true, true), layer(1, 3));
}

#[test]
fn a_commit_uses_the_maximum_and_the_mutes_of_the_prepare() {
    // forwarder.go:1123-1145 and 1429-1507
    let mut f = vp8_all_layers();
    f.provisional_allocate_prepare(&[0, 1, 2], &FULL);
    assert_eq!(
        f.provisional_allocate(12, layer(2, 3), true, false),
        Ok((true, 12))
    );
    f.set_max_spatial_layer(0).unwrap();
    f.set_max_temporal_layer(0);
    f.mute(true, true);
    f.pub_mute(true);

    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(
        &f,
        result,
        VideoAllocation {
            bandwidth_requested: 12,
            bandwidth_delta: 12,
            bandwidth_needed: 12,
            bitrates: FULL,
            target_layer: layer(2, 3),
            request_layer_spatial: 2,
            max_layer: DEFAULT_MAX_LAYER,
            ..VideoAllocation::default()
        },
    );
    assert_eq!(f.max_layer(), layer(0, 0));

    // the next prepare sees them
    f.provisional_allocate_prepare(&[0], &FULL);
    let p = f.debug_state().provisional.unwrap();
    assert_eq!((p.muted, p.pub_muted), (true, true));
    assert_eq!(p.max_layer, layer(0, 0));
    assert_eq!(p.available_layers, [0]);
    assert_eq!(p.allocated_layer, INVALID_LAYER);
}

#[test]
fn a_reset_forgets_only_the_allocated_layer() {
    // forwarder.go:1147-1152
    let mut f = vp8_all_layers();
    f.provisional_allocate_prepare(&[1], &FULL);
    let before = f.debug_state();
    f.provisional_allocate(12, layer(2, 3), true, false)
        .unwrap();
    assert_ne!(f.debug_state(), before);
    assert_eq!(f.provisional_allocate_reset(), Ok(()));
    assert_eq!(f.debug_state(), before);
}

#[test]
fn a_mute_gives_everything_back_in_every_call() {
    let mutes: [(fn(&mut Forwarder, bool) -> bool, VideoPauseReason); 2] = [
        (|f, muted| f.mute(muted, true), VideoPauseReason::Muted),
        (Forwarder::pub_mute, VideoPauseReason::PubMuted),
    ];
    for (mute, reason) in mutes {
        let mut f = vp8_all_layers();
        f.allocate_optimal(&[0, 1, 2], &FULL, false, false, NOW)
            .unwrap();
        assert_eq!(f.bandwidth_requested(&FULL), Ok(12));

        assert!(mute(&mut f, true));
        assert!(!mute(&mut f, true));
        assert!(f.is_any_muted());
        assert_eq!(f.current_layer(), INVALID_LAYER);
        // the target stays until the next allocation
        assert_eq!(f.target_layer(), layer(2, 3));
        assert_eq!(f.get_optimal_bandwidth_needed(&FULL), Ok(0));
        assert_eq!(f.distance_to_desired(&[0, 1, 2], &FULL), Ok(0.0));

        // forwarder.go:1213-1221 and 1353-1361
        f.provisional_allocate_prepare(&[0, 1, 2], &FULL);
        let give_back = VideoTransition {
            from: layer(2, 3),
            to: INVALID_LAYER,
            bandwidth_delta: -12,
        };
        let (transition, ..) = f
            .provisional_allocate_get_cooperative_transition(true)
            .unwrap();
        assert_eq!(transition, give_back);
        let (transition, ..) = f
            .provisional_allocate_get_best_weighted_transition()
            .unwrap();
        assert_eq!(transition, give_back);
        assert_eq!(
            f.provisional_allocate(PLENTY, layer(0, 0), false, true),
            Ok((false, 0))
        );

        let muted = VideoAllocation {
            pause_reason: reason,
            bandwidth_delta: -12,
            bitrates: FULL,
            max_layer: DEFAULT_MAX_LAYER,
            ..VIDEO_ALLOCATION_DEFAULT
        };
        let result = f.provisional_allocate_commit().unwrap();
        assert_allocation(&f, result, muted);

        let muted = VideoAllocation {
            bandwidth_delta: 0,
            ..muted
        };
        let result = f.pause(&[0, 1, 2], &FULL).unwrap();
        assert_allocation(&f, result, muted);
        let result = f
            .allocate_optimal(&[0, 1, 2], &FULL, true, false, NOW)
            .unwrap();
        assert_allocation(&f, result, muted);
        assert_eq!(
            f.allocate_next_higher(PLENTY, &[0, 1, 2], &FULL, true),
            Ok((muted, false))
        );
        assert_eq!(
            f.get_next_higher_transition(&FULL, true),
            Ok((VideoTransition::default(), false))
        );

        assert!(mute(&mut f, false));
        let result = f
            .allocate_optimal(&[0, 1, 2], &FULL, true, false, NOW)
            .unwrap();
        assert_eq!(result.target_layer, layer(2, 3));
        assert_eq!(result.bandwidth_delta, 12);
    }
}

#[test]
fn a_muted_deficient_track_is_still_raised() {
    // forwarder.go:1509-1585 asks only whether the last allocation was deficient
    let mut f = deficient_at(layer(0, 0));
    f.mute(true, true);
    let (alloc, boosted) = f
        .allocate_next_higher(PLENTY, &[0, 1, 2], &FULL, false)
        .unwrap();
    assert!(boosted);
    assert_eq!(alloc.target_layer, layer(0, 1));
    assert_eq!(alloc.bandwidth_needed, 0);
    assert!(!alloc.is_deficient);
}

#[test]
fn a_layer_above_the_maximum_needs_the_overshoot_and_a_selector_that_allows_it() {
    // forwarder.go:1158-1163 and 1190
    let allocate = |f: &mut Forwarder, allow_pause: bool, allow_overshoot: bool| {
        f.set_max_spatial_layer(0).unwrap();
        f.provisional_allocate_prepare(&[1], &FULL);
        f.provisional_allocate(PLENTY, layer(1, 0), allow_pause, allow_overshoot)
    };
    assert_eq!(allocate(&mut vp8_all_layers(), false, true), Ok((true, 5)));
    assert_eq!(
        allocate(&mut vp8_all_layers(), false, false),
        Ok((false, 0))
    );
    // it never counts as fitting, so it is taken only where a pause is not allowed
    assert_eq!(allocate(&mut vp8_all_layers(), true, true), Ok((false, 0)));

    // no codec yet: the null selector allows no overshoot
    let mut f = Forwarder::new(Kind::Video, ForwarderConfig::default());
    f.set_max_published_layer(2, NOW);
    f.set_max_temporal_layer_seen(3);
    assert_eq!(allocate(&mut f, false, true), Ok((false, 0)));
}

#[test]
fn the_next_higher_layer_is_found_from_each_layer() {
    // forwarder.go:1509-1703. FULL counts up by one from layer to layer.
    let mut layers = vec![INVALID_LAYER];
    layers.extend(every_layer());
    for pair in layers.windows(2) {
        let (from, to) = (pair[0], pair[1]);
        let mut f = deficient_at(from);
        assert_eq!(
            f.get_next_higher_transition(&FULL, false),
            Ok((
                VideoTransition {
                    from,
                    to,
                    bandwidth_delta: 1,
                },
                true
            ))
        );

        let before = f.last_allocation;
        assert_eq!(
            f.allocate_next_higher(0, &[], &FULL, false),
            Ok((before, false)),
            "{to} does not fit"
        );
        let (alloc, boosted) = f.allocate_next_higher(1, &[], &FULL, false).unwrap();
        assert!(boosted);
        assert_eq!(alloc.target_layer, to);
        assert_eq!(alloc.bandwidth_delta, 1);
        assert_eq!(alloc.bandwidth_requested, at(&FULL, to));
        assert_eq!(alloc.is_deficient, to != DEFAULT_MAX_LAYER);

        // the current layer has not followed yet
        if to != DEFAULT_MAX_LAYER {
            assert_eq!(
                f.get_next_higher_transition(&FULL, false),
                Ok((VideoTransition::default(), false))
            );
        }
    }

    let mut f = deficient_at(DEFAULT_MAX_LAYER);
    let before = f.last_allocation;
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[], &FULL, true),
        Ok((before, false))
    );
    assert_eq!(
        f.get_next_higher_transition(&FULL, true),
        Ok((VideoTransition::default(), false))
    );
}

#[test]
fn the_next_higher_layer_above_the_maximum_needs_the_overshoot() {
    // forwarder.go:1600-1611 and 1690-1700
    let mut f = deficient_at(layer(0, 3));
    f.vls.set_max(layer(0, 3));
    let before = f.last_allocation;
    assert_eq!(
        f.get_next_higher_transition(&FULL, false),
        Ok((VideoTransition::default(), false))
    );
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[], &FULL, false),
        Ok((before, false))
    );
    assert_eq!(
        f.get_next_higher_transition(&FULL, true),
        Ok((
            VideoTransition {
                from: layer(0, 3),
                to: layer(1, 0),
                bandwidth_delta: 1,
            },
            true
        ))
    );
    // no capacity is asked for
    let (alloc, boosted) = f.allocate_next_higher(0, &[], &FULL, true).unwrap();
    assert!(boosted);
    assert_eq!(alloc.target_layer, layer(1, 0));
    assert!(!alloc.is_deficient);
}

#[test]
fn a_higher_layer_that_needs_fewer_bits_is_allocated_but_not_offered() {
    // forwarder.go:1650-1656 passes it over, 1544-1552 does not
    let brs = [[2, 9, 0, 0], [4, 0, 0, 10], [0; 4]];
    let mut f = deficient_at(layer(0, 1));
    assert_eq!(
        f.get_next_higher_transition(&brs, false),
        Ok((
            VideoTransition {
                from: layer(0, 1),
                to: layer(1, 3),
                bandwidth_delta: 1,
            },
            true
        ))
    );
    let (alloc, boosted) = f.allocate_next_higher(0, &[], &brs, false).unwrap();
    assert!(boosted);
    assert_eq!(alloc.target_layer, layer(1, 0));
    assert_eq!(alloc.bandwidth_delta, -5);
    assert!(alloc.is_deficient);
}

#[test]
fn a_cooperative_transition_leaves_a_target_without_bitrate_for_the_current_layer() {
    // forwarder.go:1243-1269 and 1313-1325
    let mut f = vp8_all_layers();
    f.vls.set_target(layer(1, 1));
    f.vls.set_current(layer(1, 0));
    f.last_allocation.bandwidth_requested = 9;
    f.provisional_allocate_prepare(&[], &GAPS);
    let (transition, ..) = f
        .provisional_allocate_get_cooperative_transition(true)
        .unwrap();
    assert_eq!(
        transition,
        VideoTransition {
            from: layer(1, 1),
            to: layer(1, 0),
            bandwidth_delta: 4 - 9,
        }
    );
}

#[test]
fn the_best_weighted_transition_at_its_limits() {
    let transition = |brs: &Bitrates, target: VideoLayer, current: VideoLayer| {
        let mut f = vp8_all_layers();
        f.vls.set_target(target);
        f.vls.set_current(current);
        f.last_allocation.bandwidth_requested = 7;
        f.provisional_allocate_prepare(&[], brs);
        let (transition, ..) = f
            .provisional_allocate_get_best_weighted_transition()
            .unwrap();
        assert_eq!(transition.from, target);
        let p = f.debug_state().provisional.unwrap();
        assert_eq!(p.allocated_layer, transition.to);
        (transition.to, transition.bandwidth_delta)
    };
    // forwarder.go:1376-1386, a dry feed stays at the current layer
    let at_1 = layer(1, 1);
    assert_eq!(transition(&EMPTY, at_1, at_1), (at_1, -7));
    // forwarder.go:1394-1398, nothing lies below the lowest layer
    let lowest = layer(0, 0);
    assert_eq!(transition(&FULL, lowest, lowest), (INVALID_LAYER, 0));
    assert_eq!(
        transition(&FULL, INVALID_LAYER, INVALID_LAYER),
        (INVALID_LAYER, 0)
    );
    // forwarder.go:1400, a lower layer that needs more bits saves none
    let brs = [[50, 40, 30, 20], [0; 4], [0; 4]];
    assert_eq!(
        transition(&brs, layer(0, 3), layer(0, 3)),
        (INVALID_LAYER, 0)
    );
    // forwarder.go:1404-1412, 10 more for a spatial step: 90/13 at 0/0, 100/12 at 0/1,
    // 40/1 at 1/0
    let brs = [[10, 0, 0, 0], [60, 100, 0, 0], [0; 4]];
    assert_eq!(
        transition(&brs, layer(1, 1), layer(1, 1)),
        (layer(1, 0), -40)
    );
    // a layer that is not there needs 0 bits, so it saves the most
    let brs = [[10, 0, 0, 0], [0, 100, 0, 0], [0; 4]];
    assert_eq!(
        transition(&brs, layer(1, 1), layer(1, 1)),
        (layer(1, 0), -100)
    );
}

#[test]
fn the_value_of_a_transition_is_a_32_bit_float() {
    // forwarder.go:1411. 33554432 / 2 and 16777217 / 1 are the same f32, so the first one stays.
    let brs = [
        [PLENTY - 33_554_432, PLENTY - 16_777_217, PLENTY, 0],
        [0; 4],
        [0; 4],
    ];
    let mut f = vp8_all_layers();
    f.vls.set_target(layer(0, 2));
    f.provisional_allocate_prepare(&[], &brs);
    let (transition, ..) = f
        .provisional_allocate_get_best_weighted_transition()
        .unwrap();
    assert_eq!(transition.to, layer(0, 0));
    assert_eq!(transition.bandwidth_delta, -33_554_432);
}

#[test]
fn sums_wrap_as_in_go() {
    // forwarder.go:1176, capacity plus the 1 bit per second already allocated
    let mut f = vp8_all_layers();
    f.provisional_allocate_prepare(&[], &FULL);
    let max = i64::MAX;
    assert_eq!(
        f.provisional_allocate(max, layer(0, 0), true, false),
        Ok((true, 1))
    );
    assert_eq!(
        f.provisional_allocate(max, layer(0, 1), true, false),
        Ok((false, 0))
    );
    assert_eq!(
        f.provisional_allocate(max - 1, layer(0, 1), true, false),
        Ok((true, 1))
    );

    // forwarder.go:1719, the negation of the lowest i64 is itself
    let mut f = vp8_all_layers();
    f.last_allocation.bandwidth_requested = i64::MIN;
    let alloc = f.pause(&[], &EMPTY).unwrap();
    assert_eq!(alloc.bandwidth_delta, i64::MIN);
}
