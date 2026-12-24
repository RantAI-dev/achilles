//! Ours, not translated: the setters, the state between calls, and inputs Go panics on. Each
//! expected value is worked out from the Go source named beside it.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

use super::forwarder_tests::{
    EMPTY, FULL, NOW, assert_allocation, layer, opus, vp8, vp8_all_layers,
};
use super::limits_tests::{PLENTY, deficient_at};
use super::{
    ForwardError, Forwarder, ForwarderConfig, Kind, Mime, RefInfo, SenderReport,
    VIDEO_ALLOCATION_DEFAULT, VideoAllocation, VideoLayerMode, VideoPauseReason, VideoTransition,
};
use crate::buffer::INVALID_LAYER;

/// The flags LiveKit's downtrack passes, VP8, every layer seen, no layer wanted yet.
fn production() -> Forwarder {
    let mut f = Forwarder::new(Kind::Video, ForwarderConfig::default());
    f.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::Unused);
    f.set_max_published_layer(2, NOW);
    f.set_max_temporal_layer_seen(3);
    f
}

/// The call fails and the forwarder is as it was.
#[track_caller]
fn assert_invalid<T: std::fmt::Debug + PartialEq>(
    f: &mut Forwarder,
    call: impl Fn(&mut Forwarder) -> Result<T, ForwardError>,
) {
    let before = f.debug_state();
    assert_eq!(call(f), Err(ForwardError::Invalid));
    assert_eq!(f.debug_state(), before);
}

#[test]
fn a_new_forwarder_has_the_start_values_of_livekit() {
    // forwarder.go:295-324
    let f = Forwarder::new(Kind::Video, ForwarderConfig::default());
    let state = f.debug_state();
    assert_eq!(state.mime, None);
    assert_eq!(state.last_allocation, VIDEO_ALLOCATION_DEFAULT);
    assert_eq!(state.reference_layer_spatial, -1);
    assert_eq!(state.last_reference_payload_type, -1);
    assert_eq!(state.provisional, None);
    assert_eq!(state.vls.max_layer, layer(-1, 3));
    assert_eq!(state.vls.temporal_layer_selector, None);
    assert_eq!(f.pause_reason(), VideoPauseReason::FeedDry);
    assert!(!f.vls.is_overshoot_okay());

    let f = Forwarder::new(Kind::Audio, ForwarderConfig::default());
    assert_eq!(f.max_layer(), INVALID_LAYER);
}

#[test]
fn a_codec_change_keeps_what_the_selector_knows() {
    // forwarder.go:397-434 and 499-509
    let mut f = production();
    f.set_max_spatial_layer(1).unwrap();
    let before = f.debug_state();
    assert!(!before.skip_reference_ts);
    assert!(f.vls.is_overshoot_okay());

    f.determine_codec(
        Mime::Vp8,
        45_000,
        VideoLayerMode::OneSpatialLayerPerStreamIncompleteRtcpSr,
    );
    let after = f.debug_state();
    assert_eq!(after.vls, before.vls);
    assert!(after.vls.temporal_layer_selector.is_some());
    assert_eq!(after.clock_rate, 45_000);
    assert!(after.skip_reference_ts);

    // another mode does not take the flag back
    f.determine_codec(Mime::Opus, 48_000, VideoLayerMode::OneSpatialLayerPerStream);
    let last = f.debug_state();
    assert!(last.skip_reference_ts);
    assert_eq!(last.mime, Some(Mime::Opus));
    assert_eq!(last.vls, before.vls);
}

#[test]
fn a_new_max_spatial_layer_becomes_the_target_when_nothing_is_streamed() {
    // forwarder.go:685-736
    let mut f = production();
    assert_eq!(f.set_max_spatial_layer(1), Ok((true, layer(1, 3))));
    let first = VideoAllocation {
        target_layer: layer(1, 3),
        request_layer_spatial: 1,
        max_layer: layer(1, 3),
        distance_to_desired: -1.75,
        ..VIDEO_ALLOCATION_DEFAULT
    };
    assert_allocation(&f, f.last_allocation, first);
    assert_eq!(f.check_sync(), (false, 1));

    // with a target, only the maximum moves
    assert_eq!(f.set_max_spatial_layer(2), Ok((true, layer(2, 3))));
    assert_allocation(&f, f.last_allocation, first);
}

#[test]
fn a_new_max_spatial_layer_is_no_target_while_muted_or_deficient() {
    // forwarder.go:704-709
    let mute: [fn(&mut Forwarder); 3] = [
        |f| {
            f.mute(true, true);
            f.pause(&[], &EMPTY).unwrap();
        },
        |f| {
            f.pub_mute(true);
            f.pause(&[], &EMPTY).unwrap();
        },
        |f| f.last_allocation.is_deficient = true,
    ];
    for prepare in mute {
        let mut f = production();
        prepare(&mut f);
        assert_eq!(f.set_max_spatial_layer(2), Ok((true, layer(2, 3))));
        assert_eq!(f.target_layer(), INVALID_LAYER);
    }
}

#[test]
fn an_opus_forwarder_has_no_layers_in_any_call() {
    let mut f = opus();
    assert!(f.set_max_published_layer(0, NOW));
    assert!(f.set_max_temporal_layer_seen(0));
    let start = f.debug_state();
    assert_eq!(
        f.allocate_optimal(&[0], &FULL, true, false, NOW),
        Ok(VIDEO_ALLOCATION_DEFAULT)
    );
    assert_eq!(
        f.allocate_next_higher(PLENTY, &[0], &FULL, true),
        Ok((VIDEO_ALLOCATION_DEFAULT, false))
    );
    assert_eq!(
        f.get_next_higher_transition(&FULL, true),
        Ok((VideoTransition::default(), false))
    );
    assert_eq!(f.debug_state(), start);
    assert_eq!(f.bandwidth_requested(&FULL), Ok(0));
    assert_eq!(f.distance_to_desired(&[0], &FULL), Ok(0.0));
    assert_eq!(f.get_optimal_bandwidth_needed(&FULL), Ok(0));
    assert_eq!(f.check_sync(), (true, -1));
    assert_eq!(f.get_max_subscribed_spatial(), -1);

    // these do not look at the kind, the invalid maximum stops them
    f.provisional_allocate_prepare(&[0], &FULL);
    assert_eq!(
        f.provisional_allocate(PLENTY, layer(0, 0), false, true),
        Ok((false, 0))
    );
    let nothing = VideoTransition {
        from: INVALID_LAYER,
        to: INVALID_LAYER,
        bandwidth_delta: 0,
    };
    assert_eq!(
        f.provisional_allocate_get_cooperative_transition(true),
        Ok((nothing, vec![0], FULL))
    );
    assert_eq!(
        f.provisional_allocate_get_best_weighted_transition(),
        Ok((nothing, vec![0], FULL))
    );
    let dry = VideoAllocation {
        bitrates: FULL,
        ..VIDEO_ALLOCATION_DEFAULT
    };
    let result = f.provisional_allocate_commit().unwrap();
    assert_allocation(&f, result, dry);
    let result = f.pause(&[0], &FULL).unwrap();
    assert_allocation(&f, result, dry);
}

#[test]
fn a_provisional_call_before_the_first_prepare_is_invalid() {
    let f = &mut vp8_all_layers();
    assert_invalid(f, Forwarder::provisional_allocate_reset);
    assert_invalid(f, |f| {
        f.provisional_allocate(PLENTY, layer(0, 0), true, true)
    });
    assert_invalid(f, |f| {
        f.provisional_allocate_get_cooperative_transition(true)
    });
    assert_invalid(
        f,
        Forwarder::provisional_allocate_get_best_weighted_transition,
    );
    assert_invalid(f, Forwarder::provisional_allocate_commit);
}

#[test]
fn a_layer_outside_the_table_is_invalid_and_changes_nothing() {
    // the layer asked for
    let f = &mut vp8_all_layers();
    f.provisional_allocate_prepare(&[], &FULL);
    for wanted in [
        INVALID_LAYER,
        layer(0, -1),
        layer(0, 4),
        layer(i32::MIN, 0),
        layer(2, i32::MIN),
    ] {
        assert_invalid(f, |f| f.provisional_allocate(PLENTY, wanted, false, false));
    }
    // above the maximum, Go looks it up only when an overshoot is allowed
    assert_eq!(
        f.provisional_allocate(PLENTY, layer(3, 0), false, false),
        Ok((false, 0))
    );
    assert_invalid(f, |f| {
        f.provisional_allocate(PLENTY, layer(3, 0), false, true)
    });

    // the maximum
    let f = &mut deficient_at(layer(0, 0));
    f.set_max_spatial_layer(3).unwrap();
    f.provisional_allocate_prepare(&[], &FULL);
    assert_invalid(f, |f| f.get_optimal_bandwidth_needed(&FULL));
    assert_invalid(f, |f| f.allocate_optimal(&[], &FULL, true, false, NOW));
    assert_invalid(f, |f| f.allocate_next_higher(PLENTY, &[], &FULL, true));
    assert_invalid(f, |f| f.pause(&[], &FULL));
    assert_invalid(f, |f| {
        f.provisional_allocate_get_cooperative_transition(true)
    });
    assert_invalid(
        f,
        Forwarder::provisional_allocate_get_best_weighted_transition,
    );
    assert_invalid(f, Forwarder::provisional_allocate_commit);

    // the target
    let f = &mut deficient_at(layer(0, 4));
    assert_invalid(f, |f| f.bandwidth_requested(&FULL));
    assert_invalid(f, |f| f.get_next_higher_transition(&FULL, true));

    // every maximum at once in the distance
    let f = &mut vp8_all_layers();
    f.set_max_published_layer(7, NOW);
    f.set_max_spatial_layer(7).unwrap();
    assert_invalid(f, |f| f.distance_to_desired(&[7], &FULL));
    assert_eq!(f.distance_to_desired(&[1], &FULL), Ok(3.75));

    // a new maximum that would become the target
    let f = &mut production();
    assert_invalid(f, |f| f.set_max_spatial_layer(-2));
}

#[test]
fn the_acquisition_grace_ends_at_its_deadline() {
    // forwarder.go:326-366, one second after the layer was seen
    let start = || {
        let mut f = vp8();
        f.set_max_spatial_layer(2).unwrap();
        f.set_max_temporal_layer_seen(3);
        assert!(f.set_max_published_layer(1, NOW));
        f
    };
    let deadline = NOW + 1_000_000_000;
    for (now, wanted) in [(deadline - 1, 2), (deadline, 1)] {
        let mut f = start();
        let alloc = f
            .allocate_optimal(&[0, 1], &FULL, false, false, now)
            .unwrap();
        assert_eq!(alloc.target_layer, layer(wanted, 3));
        assert_eq!(alloc.request_layer_spatial, wanted);
    }

    let mut f = start();
    assert!(!f.set_max_published_layer(1, NOW + 5), "seen already");
    assert_eq!(f.debug_state().acquire_deadline, deadline);
    assert!(!f.maybe_expire_acquire_grace(deadline - 1));
    assert!(f.needs_periodic_sync_check());
    assert!(f.maybe_expire_acquire_grace(deadline));
    assert!(!f.needs_periodic_sync_check());
    assert!(!f.debug_state().enable_start_at_desired_quality);
    assert!(!f.debug_state().vls.enable_start_at_desired_quality);
    // switched off for good
    assert!(f.set_max_published_layer(2, NOW));
    assert!(!f.needs_periodic_sync_check());

    // a layer arrived in time
    let mut f = start();
    f.set_current_layer_for_test(layer(1, 0));
    assert!(!f.maybe_expire_acquire_grace(deadline));
    assert!(!f.needs_periodic_sync_check());

    // a higher layer while one is forwarded arms nothing
    let mut f = vp8();
    f.set_current_layer_for_test(layer(0, 0));
    assert!(f.set_max_published_layer(2, NOW));
    assert!(!f.needs_periodic_sync_check());
}

#[test]
fn the_max_subscribed_layer_waits_for_the_report_of_the_reference_layer() {
    // forwarder.go:777-798
    let mut f = vp8_all_layers();
    f.set_max_spatial_layer(0).unwrap();
    assert_eq!(f.get_max_subscribed_spatial(), 0);
    f.set_current_layer_for_test(layer(1, 0));
    assert_eq!(f.get_max_subscribed_spatial(), 1);
    f.reference_layer_spatial = 2;
    assert_eq!(f.get_max_subscribed_spatial(), 2);
    f.ref_infos[2].sender_report = Some(SenderReport::default());
    assert_eq!(f.get_max_subscribed_spatial(), 1);
    f.mute(true, true);
    assert_eq!(f.get_max_subscribed_spatial(), -1);
}

#[test]
fn a_resync_forgets_the_source_and_a_restart_everything_about_it() {
    // forwarder.go:1785-1828
    let mut f = vp8_all_layers();
    f.allocate_optimal(&[], &FULL, false, false, NOW).unwrap();
    f.set_current_layer_for_test(layer(2, 0));
    assert_eq!(f.check_sync(), (true, 2));
    f.last_ssrc = 7;
    f.last_reference_payload_type = 96;
    f.last_switch_ext_incoming_ts = 8;
    f.reference_layer_spatial = 2;
    f.dummy_start_ts_offset = 9;
    f.ref_infos[1] = RefInfo {
        sender_report: Some(SenderReport::default()),
        ts_offset: 10,
        is_ts_offset_valid: true,
    };
    f.ref_video_layer_mode = VideoLayerMode::OneSpatialLayerPerStream;

    let mut expected = f.debug_state();
    f.resync();
    expected.last_ssrc = 0;
    expected.vls.current_layer = INVALID_LAYER;
    assert_eq!(f.debug_state(), expected);
    assert_eq!(f.check_sync(), (false, 2));

    f.restart();
    expected.last_reference_payload_type = -1;
    expected.last_switch_ext_incoming_ts = 0;
    expected.reference_layer_spatial = -1;
    expected.dummy_start_ts_offset = 0;
    expected.ref_infos = [RefInfo::default(); 3];
    expected.ref_video_layer_mode = VideoLayerMode::Unused;
    expected.vls.target_layer = INVALID_LAYER;
    expected.vls.previous_target_layer = INVALID_LAYER;
    expected.vls.request_spatial = -1;
    assert_eq!(f.debug_state(), expected);

    // only a mute by the publisher moves the threshold
    f.mute(true, true);
    assert_eq!(f.debug_state().resume_behind_threshold, 0.0);
    f.pub_mute(true);
    assert_eq!(f.debug_state().resume_behind_threshold, 0.2);
}
