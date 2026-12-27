//! Ours, not translated: each expected value is worked out from the Go source named beside it.

use super::temporallayerselector::Vp8;
use super::{BaseDebugState, Null, Simulcast, VideoLayerSelector, VideoLayerSelectorResult};
use crate::buffer::{INVALID_LAYER, VideoLayer};
use crate::codec::vp8::Vp8Descriptor;
use crate::packet::PacketInfo;

/// Numbers no layer has, apart from the invalid -1.
const OUT_OF_RANGE: [i32; 5] = [-2, 3, 100, i32::MAX, i32::MIN];

fn layer(spatial: i32, temporal: i32) -> VideoLayer {
    VideoLayer { spatial, temporal }
}

fn delta(spatial: i32, temporal: i32) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: 0,
        ext_timestamp: 0,
        ssrc: 0,
        payload_type: 0,
        marker: false,
        payload: &[],
        spatial,
        temporal,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

fn key(spatial: i32, temporal: i32) -> PacketInfo<'static> {
    PacketInfo {
        is_key_frame: true,
        ..delta(spatial, temporal)
    }
}

/// A VP8 delta packet that starts a layer sync frame of temporal layer `tid`.
fn sync(tid: i32, marker: bool) -> PacketInfo<'static> {
    PacketInfo {
        marker,
        vp8: Some(Vp8Descriptor {
            s: true,
            y: true,
            ..Vp8Descriptor::default()
        }),
        ..delta(-1, tid)
    }
}

/// A selector that sees three spatial layers and may forward all of them.
fn simulcast(current: VideoLayer, target: VideoLayer) -> Simulcast {
    let mut s = Simulcast::new();
    s.set_max(layer(2, 3));
    s.set_max_seen(layer(2, 3));
    s.set_target(target);
    s.set_current(current);
    s
}

fn not_selected() -> VideoLayerSelectorResult {
    VideoLayerSelectorResult::default()
}

fn selected() -> VideoLayerSelectorResult {
    VideoLayerSelectorResult {
        is_selected: true,
        ..not_selected()
    }
}

fn switched() -> VideoLayerSelectorResult {
    VideoLayerSelectorResult {
        is_switching: true,
        ..selected()
    }
}

fn resumed() -> VideoLayerSelectorResult {
    VideoLayerSelectorResult {
        is_resuming: true,
        ..switched()
    }
}

#[test]
fn a_new_selector_knows_no_layer() {
    // base.go:44-55
    let initial = BaseDebugState {
        temporal_layer_selector: None,
        max_layer: INVALID_LAYER,
        max_seen_layer: INVALID_LAYER,
        target_layer: INVALID_LAYER,
        previous_target_layer: INVALID_LAYER,
        request_spatial: -1,
        current_layer: INVALID_LAYER,
        previous_layer: INVALID_LAYER,
        enable_start_at_desired_quality: false,
    };
    assert_eq!(Simulcast::new().debug_state(), initial);
    assert_eq!(Null::new().debug_state(), initial);
}

#[test]
fn a_start_at_the_desired_quality_waits_for_a_key_frame_of_the_target() {
    let mut s = simulcast(INVALID_LAYER, layer(1, 3));
    s.set_enable_start_at_desired_quality(true);
    let before = s.debug_state();

    // simulcast.go:96, no key frame, no start
    for spatial in 0..3 {
        assert_eq!(s.select(&delta(spatial, 0), spatial), not_selected());
    }
    // simulcast.go:108, a key frame of another layer
    assert_eq!(s.select(&key(0, 0), 0), not_selected());
    assert_eq!(s.select(&key(2, 0), 2), not_selected());
    assert_eq!(s.debug_state(), before);

    // simulcast.go:125-141. The target stays: 1 is neither the max nor the highest layer seen.
    assert_eq!(s.select(&key(1, 0), 1), resumed());
    assert_eq!(s.get_current(), layer(1, 0));
    assert_eq!(s.get_target(), layer(1, 3));
    assert_eq!(s.debug_state().previous_layer, INVALID_LAYER);
    assert_eq!(s.debug_state().previous_target_layer, layer(1, 3));
}

#[test]
fn an_opportunistic_start_takes_the_first_key_frame_up_to_the_target() {
    let mut s = simulcast(INVALID_LAYER, layer(1, 3));
    // simulcast.go:96
    assert_eq!(s.select(&delta(0, 0), 0), not_selected());
    // simulcast.go:114, above the target
    assert_eq!(s.select(&key(2, 0), 2), not_selected());
    assert_eq!(s.get_current(), INVALID_LAYER);
    // simulcast.go:114-116, below the target
    assert_eq!(s.select(&key(0, 2), 0), resumed());
    assert_eq!(s.get_current(), layer(0, 2));
    assert_eq!(s.get_target(), layer(1, 3));
}

#[test]
fn a_switch_up_happens_at_a_key_frame() {
    let mut s = simulcast(layer(0, 1), layer(1, 3));
    // simulcast.go:96
    assert_eq!(s.select(&delta(1, 0), 1), not_selected());
    assert_eq!(s.select(&delta(0, 1), 0), selected());
    // simulcast.go:114, above the target
    assert_eq!(s.select(&key(2, 0), 2), not_selected());
    assert_eq!(s.get_current(), layer(0, 1));

    // simulcast.go:125-140, the current layer was valid, so nothing resumes
    assert_eq!(s.select(&key(1, 0), 1), switched());
    assert_eq!(s.get_current(), layer(1, 0));
    assert_eq!(s.get_target(), layer(1, 3));
    assert_eq!(s.debug_state().previous_layer, layer(0, 1));
    assert_eq!(s.select(&delta(0, 1), 0), not_selected());
    assert_eq!(s.select(&delta(1, 1), 1), selected());
}

#[test]
fn a_switch_up_steps_through_the_layers_below_the_target() {
    let mut s = simulcast(layer(0, 1), layer(2, 3));
    // simulcast.go:114, a key frame between the current layer and the target is taken
    assert_eq!(s.select(&key(1, 0), 1), switched());
    assert_eq!(s.get_current(), layer(1, 0));
    assert_eq!(s.get_target(), layer(2, 3));
    assert_eq!(s.select(&key(2, 0), 2), switched());
    assert_eq!(s.get_current(), layer(2, 0));
    assert_eq!(s.get_target(), layer(2, 3));
}

#[test]
fn a_switch_down_happens_at_a_key_frame() {
    let mut s = simulcast(layer(2, 1), layer(1, 3));
    // simulcast.go:96
    assert_eq!(s.select(&delta(1, 0), 1), not_selected());
    // simulcast.go:119, below the target
    assert_eq!(s.select(&key(0, 0), 0), not_selected());
    assert_eq!(s.get_current(), layer(2, 1));
    // simulcast.go:119-121
    assert_eq!(s.select(&key(1, 2), 1), switched());
    assert_eq!(s.get_current(), layer(1, 2));
    assert_eq!(s.get_target(), layer(1, 3));
    assert_eq!(s.select(&delta(2, 1), 2), not_selected());
}

#[test]
fn a_packet_of_another_layer_is_not_selected() {
    let mut s = simulcast(layer(1, 3), layer(1, 3));
    let before = s.debug_state();
    for spatial in [0, 2] {
        // simulcast.go:87, nothing to switch at the target, simulcast.go:158
        assert_eq!(s.select(&delta(spatial, 0), spatial), not_selected());
        assert_eq!(s.select(&key(spatial, 0), spatial), not_selected());
    }
    assert_eq!(s.debug_state(), before);

    // simulcast.go:157, the marker is passed on whether the packet is selected or not
    for spatial in [0, 1] {
        let end = PacketInfo {
            marker: true,
            ..delta(spatial, 0)
        };
        let result = s.select(&end, spatial);
        assert!(result.rtp_marker);
        assert_eq!(result.is_selected, spatial == 1);
    }
}

#[test]
fn the_layer_argument_counts_and_not_the_layer_of_the_packet() {
    // simulcast.go:108-158 read `layer`, only the temporal layer comes from the packet
    let mut s = simulcast(layer(0, 1), layer(1, 3));
    assert_eq!(s.select(&key(2, 2), 1), switched());
    assert_eq!(s.get_current(), layer(1, 2));
}

#[test]
fn a_paused_selector_resumes_at_a_key_frame() {
    let mut s = simulcast(INVALID_LAYER, INVALID_LAYER);
    // simulcast.go:87, current and target are both -1
    for spatial in 0..3 {
        assert_eq!(s.select(&key(spatial, 0), spatial), not_selected());
    }
    assert_eq!(s.get_current(), INVALID_LAYER);

    s.set_target(layer(1, 3));
    assert_eq!(s.select(&delta(1, 0), 1), not_selected());
    // simulcast.go:93 and 67-69
    assert_eq!(s.select(&key(1, 0), 1), resumed());
    assert_eq!(s.get_current(), layer(1, 0));
}

#[test]
fn an_invalid_target_alone_does_not_stop_the_current_layer() {
    let mut s = simulcast(layer(1, 3), layer(1, 3));
    s.set_target(INVALID_LAYER);
    // simulcast.go:158, dropping while paused is the forwarder's work
    assert_eq!(s.select(&delta(1, 0), 1), selected());
    // simulcast.go:119, -1 is below every layer, so a lower key frame is still taken
    assert_eq!(s.select(&key(2, 0), 2), not_selected());
    assert_eq!(s.select(&key(0, 0), 0), switched());
    assert_eq!(s.get_current(), layer(0, 0));
    assert_eq!(s.get_target(), INVALID_LAYER);
}

#[test]
fn a_packet_without_a_layer_counts_as_selected_before_the_start() {
    // simulcast.go:158, -1 == -1
    let mut s = Simulcast::new();
    assert_eq!(s.select(&delta(-1, 0), -1), selected());
}

#[test]
fn a_rollback_restores_the_layers_before_the_switch() {
    let mut s = simulcast(layer(0, 1), layer(2, 3));
    s.set_max(layer(1, 3));
    // simulcast.go:135-137, the max pulls the target down to the new layer
    assert_eq!(s.select(&key(1, 0), 1), switched());
    assert_eq!(s.get_target(), layer(1, 3));

    // base.go:155-156
    s.rollback();
    assert_eq!(s.get_current(), layer(0, 1));
    assert_eq!(s.get_target(), layer(2, 3));
    s.rollback();
    assert_eq!(s.get_current(), layer(0, 1));
    assert_eq!(s.get_target(), layer(2, 3));
}

#[test]
fn a_rollback_without_a_switch_goes_back_to_the_previous_layer() {
    // base.go:155, `set_current` does not set the previous layer
    let mut s = simulcast(layer(1, 1), layer(1, 3));
    s.rollback();
    assert_eq!(s.get_current(), INVALID_LAYER);
    assert_eq!(s.get_target(), layer(1, 3));
}

#[test]
fn a_rollback_keeps_a_target_set_after_the_switch() {
    let mut s = simulcast(layer(0, 1), layer(1, 3));
    assert_eq!(s.select(&key(1, 0), 1), switched());
    // base.go:94, `set_target` sets the previous target too
    s.set_target(layer(2, 2));
    s.rollback();
    assert_eq!(s.get_current(), layer(0, 1));
    assert_eq!(s.get_target(), layer(2, 2));
}

#[test]
fn a_current_layer_above_the_max_is_dialed_back_at_a_key_frame() {
    let mut s = simulcast(layer(2, 1), layer(2, 3));
    s.set_max_spatial(0);
    // simulcast.go:145, no key frame, then a key frame still above the max
    assert_eq!(s.select(&delta(0, 0), 0), not_selected());
    assert_eq!(s.select(&key(1, 0), 1), not_selected());
    assert_eq!(s.get_current(), layer(2, 1));

    // simulcast.go:146-153, the temporal layer is kept and nothing resumes
    assert_eq!(s.select(&key(0, 2), 0), switched());
    assert_eq!(s.get_current(), layer(0, 1));
    assert_eq!(s.get_target(), layer(0, 3));
    assert_eq!(s.debug_state().previous_layer, layer(2, 1));
    assert_eq!(s.debug_state().previous_target_layer, layer(2, 3));
}

#[test]
fn a_dial_back_below_the_max_keeps_the_target() {
    let mut s = simulcast(layer(2, 1), layer(2, 3));
    s.set_max(layer(1, 3));
    // simulcast.go:150, 0 is neither the max nor the highest layer seen
    assert_eq!(s.select(&key(0, 0), 0), switched());
    assert_eq!(s.get_current(), layer(0, 1));
    assert_eq!(s.get_target(), layer(2, 3));
}

#[test]
fn a_highest_seen_layer_below_the_current_one_moves_nothing_by_itself() {
    let mut s = simulcast(layer(2, 1), layer(2, 3));
    s.set_max_seen(layer(0, 3));
    let before = s.debug_state();
    // simulcast.go:87 and 145, neither block is entered
    assert_eq!(s.select(&key(0, 0), 0), not_selected());
    assert_eq!(s.select(&delta(2, 1), 2), selected());
    assert_eq!(s.debug_state(), before);
}

#[test]
fn a_switch_to_the_highest_layer_seen_makes_it_the_target() {
    let mut s = simulcast(layer(0, 1), layer(2, 3));
    s.set_max_seen_spatial(1);
    // simulcast.go:136-137
    assert_eq!(s.select(&key(1, 0), 1), switched());
    assert_eq!(s.get_target(), layer(1, 3));
}

#[test]
fn check_sync_compares_the_requested_layer_with_the_current_one() {
    // base.go:111-113
    let mut s = Simulcast::new();
    assert_eq!(s.check_sync(), (true, -1));
    s.set_request_spatial(2);
    assert_eq!(s.check_sync(), (false, 2));
    s.set_current(layer(1, 3));
    assert_eq!(s.check_sync(), (false, 2));
    s.set_current(layer(2, -1));
    assert_eq!(s.check_sync(), (true, 2));
    s.set_request_spatial(-1);
    assert_eq!(s.check_sync(), (false, -1));
}

#[test]
fn without_a_temporal_selector_the_temporal_layer_stays() {
    // base.go:179
    let mut s = simulcast(layer(1, 0), layer(1, 2));
    assert_eq!(s.select_temporal(&sync(1, true)), 0);
    assert_eq!(s.get_current(), layer(1, 0));
}

#[test]
fn a_temporal_selector_moves_the_temporal_layer() {
    let mut s = simulcast(layer(1, 0), layer(1, 2));
    s.set_temporal_layer_selector(Some(Box::new(Vp8::new())));
    assert_eq!(s.debug_state().temporal_layer_selector, Some("vp8"));
    // base.go:160-177 with vp8.go:53-56, a sync frame raises one layer
    assert_eq!(s.select_temporal(&sync(1, false)), 1);
    assert_eq!(s.get_current(), layer(1, 1));

    // vp8.go:60-62, a step down waits for the end of the frame: this packet and the next differ
    s.set_target(layer(1, 0));
    assert_eq!(s.select_temporal(&sync(1, false)), 1);
    assert_eq!(s.get_current(), layer(1, 1));
    assert_eq!(s.select_temporal(&sync(1, true)), 1);
    assert_eq!(s.get_current(), layer(1, 0));

    s.set_temporal_layer_selector(None);
    s.set_target(layer(1, 2));
    assert_eq!(s.select_temporal(&sync(1, false)), 0);
    assert_eq!(s.debug_state().temporal_layer_selector, None);
}

#[test]
fn only_the_simulcast_selector_may_overshoot() {
    // simulcast.go:59-61, base.go:65-67
    assert!(Simulcast::new().is_overshoot_okay());
    assert!(!Null::new().is_overshoot_okay());
    assert!(VideoLayerSelector::Simulcast(Simulcast::new()).is_overshoot_okay());
    assert!(!VideoLayerSelector::Null(Null::new()).is_overshoot_okay());
}

#[test]
fn every_setter_keeps_numbers_outside_the_range() {
    // base.go:77-138, plain assignments
    for v in OUT_OF_RANGE {
        let mut s = Simulcast::new();
        s.set_max_spatial(v);
        s.set_max_temporal(v);
        s.set_max_seen_spatial(v);
        s.set_max_seen_temporal(v);
        assert_eq!((s.get_max(), s.get_max_seen()), (layer(v, v), layer(v, v)));
        s.set_max(layer(v, 0));
        s.set_max_seen(layer(0, v));
        s.set_target(layer(v, v));
        s.set_current(layer(v, v));
        s.set_request_spatial(v);
        assert_eq!((s.get_max(), s.get_max_seen()), (layer(v, 0), layer(0, v)));
        assert_eq!(
            (s.get_target(), s.get_current()),
            (layer(v, v), layer(v, v))
        );
        assert_eq!(s.get_request_spatial(), v);
        assert_eq!(s.check_sync(), (true, v));
    }
}

#[test]
fn a_key_frame_of_a_target_outside_the_range_is_taken() {
    for v in OUT_OF_RANGE {
        let mut s = simulcast(layer(0, 0), layer(v, v));
        // simulcast.go:114 for a number above 0, simulcast.go:119 for one below
        assert_eq!(s.select(&key(v, v), v), switched(), "{v}");
        assert_eq!(s.get_current(), layer(v, v), "{v}");
        assert_eq!(s.get_target(), layer(v, v), "{v}");
    }
}

#[test]
fn a_max_outside_the_range_dials_back_only_from_above() {
    for v in OUT_OF_RANGE {
        let mut s = simulcast(layer(2, 1), layer(2, 3));
        s.set_max(layer(v, v));
        // simulcast.go:145
        let below = v < 2;
        let expected = if below { switched() } else { not_selected() };
        assert_eq!(s.select(&key(v, v), v), expected, "{v}");
        let spatial = if below { v } else { 2 };
        assert_eq!(s.get_current(), layer(spatial, 1), "{v}");
        assert_eq!(s.get_target(), layer(spatial, 3), "{v}");
    }
}

#[test]
fn a_highest_seen_layer_outside_the_range_leaves_the_target() {
    for v in OUT_OF_RANGE {
        let mut s = simulcast(layer(0, 0), layer(2, 3));
        s.set_max(layer(i32::MAX, 3));
        s.set_max_seen(layer(v, v));
        // simulcast.go:136
        assert_eq!(s.select(&key(1, 0), 1), switched(), "{v}");
        assert_eq!(s.get_target(), layer(2, 3), "{v}");
    }
}

#[test]
fn temporal_numbers_outside_the_range_do_not_end_the_process() {
    for v in OUT_OF_RANGE {
        let mut s = simulcast(layer(1, 0), layer(1, 2));
        s.set_temporal_layer_selector(Some(Box::new(Vp8::new())));
        // vp8.go:53, the packet is not one layer above the current one
        assert_eq!(s.select_temporal(&sync(v, false)), 0, "{v}");
    }

    let mut s = simulcast(layer(1, i32::MAX), layer(1, i32::MIN));
    s.set_temporal_layer_selector(Some(Box::new(Vp8::new())));
    assert_eq!(s.select_temporal(&sync(0, true)), i32::MAX);
    assert_eq!(s.get_current(), layer(1, i32::MIN));
    s.set_target(layer(1, i32::MAX));
    // vp8.go:53, temporal layer 0 is not one above the lowest number
    assert_eq!(s.select_temporal(&sync(0, true)), i32::MIN);
}

#[test]
fn the_null_selector_keeps_what_it_is_told_and_selects_nothing() {
    let mut s = VideoLayerSelector::Null(Null::new());
    s.set_enable_start_at_desired_quality(true);
    s.set_max(layer(2, 3));
    s.set_max_spatial(1);
    s.set_max_temporal(2);
    s.set_max_seen(layer(2, 3));
    s.set_max_seen_spatial(0);
    s.set_max_seen_temporal(1);
    s.set_target(layer(1, 2));
    s.set_request_spatial(1);
    s.set_current(layer(1, 1));
    assert_eq!(s.get_max(), layer(1, 2));
    assert_eq!(s.get_max_seen(), layer(0, 1));
    assert_eq!(s.get_target(), layer(1, 2));
    assert_eq!(s.get_request_spatial(), 1);
    assert_eq!(s.get_current(), layer(1, 1));
    assert_eq!(s.check_sync(), (true, 1));

    // base.go:140-142, not even the marker is passed on
    let end = PacketInfo {
        marker: true,
        ..key(1, 0)
    };
    let before = s.debug_state();
    assert!(before.enable_start_at_desired_quality);
    assert_eq!(s.select(&end, 1), not_selected());
    assert_eq!(s.debug_state(), before);

    // base.go:159-180
    assert_eq!(s.select_temporal(&sync(2, false)), 1);
    s.set_temporal_layer_selector(Some(Box::new(Vp8::new())));
    assert_eq!(s.select_temporal(&sync(2, false)), 2);
    assert_eq!(s.get_current(), layer(1, 2));

    // base.go:155-156
    s.rollback();
    assert_eq!(s.get_current(), INVALID_LAYER);
    assert_eq!(s.get_target(), layer(1, 2));
}

#[test]
fn the_enum_reaches_every_method_of_the_simulcast_selector() {
    let mut s = VideoLayerSelector::Simulcast(Simulcast::new());
    s.set_enable_start_at_desired_quality(true);
    s.set_max(layer(2, 3));
    s.set_max_spatial(2);
    s.set_max_temporal(2);
    s.set_max_seen(layer(1, 1));
    s.set_max_seen_spatial(2);
    s.set_max_seen_temporal(3);
    s.set_target(layer(2, 2));
    s.set_request_spatial(2);
    s.set_current(INVALID_LAYER);
    assert_eq!(s.get_max(), layer(2, 2));
    assert_eq!(s.get_max_seen(), layer(2, 3));
    assert_eq!(s.get_target(), layer(2, 2));
    assert_eq!(s.get_request_spatial(), 2);
    assert_eq!(s.check_sync(), (false, 2));

    assert_eq!(s.select(&key(2, 0), 2), resumed());
    assert_eq!(s.get_current(), layer(2, 0));
    assert_eq!(s.check_sync(), (true, 2));
    s.set_temporal_layer_selector(Some(Box::new(Vp8::new())));
    assert_eq!(s.select_temporal(&sync(1, false)), 1);
    s.rollback();
    assert_eq!(s.get_current(), INVALID_LAYER);
}

#[test]
fn a_simulcast_selector_takes_over_the_state_of_another() {
    // simulcast.go:32-42
    let mut null = Null::new();
    null.set_enable_start_at_desired_quality(true);
    null.set_max(layer(2, 3));
    null.set_max_seen(layer(1, 2));
    null.set_target(layer(1, 1));
    null.set_request_spatial(1);
    null.set_current(layer(0, 1));
    null.set_temporal_layer_selector(Some(Box::new(Vp8::new())));
    let state = null.debug_state();

    let first = Simulcast::from_other(VideoLayerSelector::Null(null));
    assert_eq!(first.debug_state(), state);
    let second = Simulcast::from_other(VideoLayerSelector::Simulcast(first));
    assert_eq!(second.debug_state(), state);
    assert!(second.is_overshoot_okay());
}
