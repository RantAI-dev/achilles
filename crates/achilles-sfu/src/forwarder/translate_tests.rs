//! Translated from `pkg/sfu/forwarder_test.go`: the answer to every packet of one source, and to
//! the first one of another.
#![allow(clippy::unwrap_used, reason = "tests")]

use super::forwarder_tests::{layer, opus, vp8};
use super::test_packets::{
    NOW, OTHER_SSRC, SSRC, descriptor, dropped, packet, rtp, translate, with_header, with_vp8,
};
use super::{Forwarder, ForwarderConfig, Kind, Mime, TranslationParams, VideoLayerMode};
use crate::buffer::{DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL};
use crate::codec::vp8::Vp8Descriptor;
use crate::packet::PacketInfo;
use crate::rtpmunger::SequenceNumberOrdering::{Contiguous, Gap, OutOfOrder};
use crate::videolayerselector::VideoLayerSelectorResult;

const TS: u64 = 0xab_cdef;

fn padding_only(sn: u64) -> PacketInfo<'static> {
    PacketInfo {
        payload: &[],
        ..packet(sn, TS, SSRC)
    }
}

// forwarder_test.go:1291-1310, TestForwarderGetTranslationParamsMuted
#[test]
fn forwarder_get_translation_params_muted() {
    let mut f = vp8();
    f.mute(true, true);

    assert_eq!(translate(&mut f, &padding_only(23333), 0), dropped());
}

// forwarder_test.go:1312-1494, TestForwarderGetTranslationParamsAudio
#[test]
fn forwarder_get_translation_params_audio() {
    let mut f = opus();
    let forwarded = |ordering, sn| TranslationParams {
        rtp: rtp(ordering, sn, TS),
        ..TranslationParams::default()
    };

    // should not start on an out-of-order packet
    let late = PacketInfo {
        is_out_of_order: true,
        ..packet(23332, TS, SSRC)
    };
    assert_eq!(translate(&mut f, &late, 0), dropped());
    assert!(!f.started);
    assert_eq!(f.last_ssrc, 0);

    // should lock onto the first in-order packet
    let first = packet(23333, TS, SSRC);
    assert_eq!(
        translate(&mut f, &first, 0),
        TranslationParams {
            is_starting: true,
            ..forwarded(Contiguous, 23333)
        }
    );
    assert!(f.started);
    assert_eq!(f.last_ssrc, SSRC);

    // send a duplicate, should be dropped
    assert_eq!(translate(&mut f, &first, 0), dropped());

    // add a missing sequence number to the cache. Go excludes 23334 from the range map itself; a
    // padding only packet in order does the same
    assert_eq!(translate(&mut f, &padding_only(23334), 0), dropped());

    translate(&mut f, &packet(23336, TS, SSRC), 0);

    // out-of-order packet should get offset from cache
    assert_eq!(
        translate(&mut f, &packet(23335, TS, SSRC), 0),
        forwarded(OutOfOrder, 23334)
    );

    // padding only packet in order should be dropped
    assert_eq!(translate(&mut f, &padding_only(23337), 0), dropped());

    // in order packet should be forwarded
    assert_eq!(
        translate(&mut f, &packet(23338, TS, SSRC), 0),
        forwarded(Contiguous, 23336)
    );

    // padding only packet after a gap should not be dropped
    assert_eq!(
        translate(&mut f, &padding_only(23340), 0),
        forwarded(Gap, 23338)
    );

    // out-of-order should be forwarded using cache
    assert_eq!(
        translate(&mut f, &packet(23336, TS, SSRC), 0),
        forwarded(OutOfOrder, 23335)
    );

    // switching source should lock onto the new source, but sequence number should be contiguous
    assert_eq!(
        translate(&mut f, &packet(123, 0xfe_dcba, OTHER_SSRC), 0),
        TranslationParams {
            rtp: rtp(Contiguous, 23339, 0xab_cdf0),
            ..TranslationParams::default()
        }
    );
    assert_eq!(f.last_ssrc, OTHER_SSRC);
}

// forwarder_test.go:1496-1952, TestForwarderGetTranslationParamsVideo
#[test]
fn forwarder_get_translation_params_video() {
    let mut f = vp8();
    let delta = Vp8Descriptor {
        is_key_frame: false,
        ..descriptor()
    };
    let key = descriptor();
    let marked = |sn, vp8| PacketInfo {
        marker: true,
        ..with_vp8(packet(sn, TS, SSRC), vp8)
    };
    let forwarded = |ordering, sn| TranslationParams {
        rtp: rtp(ordering, sn, TS),
        ..TranslationParams::default()
    };

    // should not start on an out-of-order packet
    let late = PacketInfo {
        is_out_of_order: true,
        ..marked(23332, &delta)
    };
    assert_eq!(translate(&mut f, &late, 0), dropped());
    assert!(!f.started);
    assert_eq!(f.last_ssrc, 0);

    // no target layers, should drop
    assert_eq!(translate(&mut f, &marked(23333, &delta), 0), dropped());

    // although target layer matches, not a key frame, so should drop
    f.vls.set_target(layer(0, 1));
    assert_eq!(translate(&mut f, &marked(23333, &delta), 0), dropped());

    // should lock onto packet (key frame)
    let first = marked(23333, &key);
    assert_eq!(
        translate(&mut f, &first, 0),
        with_header(
            TranslationParams {
                is_starting: true,
                is_switching: true,
                is_resuming: true,
                marker: true,
                ..forwarded(Contiguous, 23333)
            },
            6,
            &key
        )
    );
    assert!(f.started);
    assert_eq!(f.last_ssrc, SSRC);

    // send a duplicate, should be dropped
    assert_eq!(
        translate(&mut f, &first, 0),
        TranslationParams {
            marker: true,
            ..dropped()
        }
    );

    // out-of-order packet not in cache should be dropped
    let old = with_vp8(packet(23332, TS, SSRC), &key);
    assert_eq!(translate(&mut f, &old, 0), dropped());

    // padding only packet in order should be dropped
    let padding = with_vp8(padding_only(23334), &key);
    assert_eq!(translate(&mut f, &padding, 0), dropped());

    // in order packet should be forwarded
    let next = with_vp8(packet(23335, TS, SSRC), &key);
    assert_eq!(
        translate(&mut f, &next, 0),
        with_header(forwarded(Contiguous, 23334), 6, &key)
    );

    // temporal layer matching target, should be forwarded
    let on_target = Vp8Descriptor {
        s: true,
        picture_id: 13468,
        tid: 1,
        ..descriptor()
    };
    let pkt = with_vp8(packet(23336, TS, SSRC), &on_target);
    assert_eq!(
        translate(&mut f, &pkt, 0),
        with_header(forwarded(Contiguous, 23335), 6, &on_target)
    );

    // temporal layer higher than target, should be dropped
    let above_target = Vp8Descriptor {
        picture_id: 13468,
        tid: 2,
        ..descriptor()
    };
    let pkt = with_vp8(packet(23337, TS, SSRC), &above_target);
    assert_eq!(
        translate(&mut f, &pkt, 0),
        TranslationParams {
            should_drop: true,
            ..forwarded(Contiguous, 23336)
        }
    );

    // RTP sequence number and VP8 picture id should be contiguous after dropping higher temporal layer picture
    let after_drop = Vp8Descriptor {
        picture_id: 13469,
        tl0_pic_idx: 234,
        ..delta
    };
    let pkt = with_vp8(packet(23338, TS, SSRC), &after_drop);
    assert_eq!(
        translate(&mut f, &pkt, 0),
        with_header(forwarded(Contiguous, 23336), 6, &after_drop)
    );

    // padding only packet after a gap should be forwarded
    assert_eq!(
        translate(&mut f, &padding_only(23340), 0),
        forwarded(Gap, 23338)
    );

    // out-of-order should be forwarded using cache, even if it is padding only
    assert_eq!(
        translate(&mut f, &padding_only(23339), 0),
        forwarded(OutOfOrder, 23337)
    );

    // switching SSRC (happens for new layer or new track source)
    // should lock onto the new source, but sequence number should be contiguous
    f.vls.set_target(layer(1, 1));
    let other = Vp8Descriptor {
        m: false,
        picture_id: 45,
        tl0_pic_idx: 12,
        key_idx: 30,
        header_size: 5,
        ..descriptor()
    };
    let expected = Vp8Descriptor {
        picture_id: 13470,
        tl0_pic_idx: 235,
        key_idx: 24,
        ..descriptor()
    };
    let pkt = with_vp8(packet(123, 0xfe_dcba, OTHER_SSRC), &other);
    assert_eq!(
        translate(&mut f, &pkt, 1),
        with_header(
            TranslationParams {
                is_switching: true,
                rtp: rtp(Contiguous, 23339, 0xab_cdf0),
                ..TranslationParams::default()
            },
            5,
            &expected
        )
    );
    assert_eq!(f.last_ssrc, OTHER_SSRC);
}

// forwarder_test.go:1954-1994, TestForwarderVP8TemporalUpSwitchAtLayerSync
#[test]
fn forwarder_vp8_temporal_up_switch_at_layer_sync() {
    let mut f = vp8();
    f.vls.set_current(layer(0, 0));
    f.vls.set_target(layer(0, 2));
    let sync = |picture_id, tid, y| Vp8Descriptor {
        s: true,
        i: true,
        picture_id,
        t: true,
        tid,
        y,
        ..Vp8Descriptor::default()
    };

    // a frame without Y may reference a dropped frame of its layer
    let steps = [
        ("TL2 without Y", 2, false, 0),
        ("TL1 without Y", 1, false, 0),
        ("TL0", 0, false, 0),
        ("TL2 with Y before TL1 sync", 2, true, 0),
        ("TL1 with Y", 1, true, 1),
        ("TL2 without Y after TL1 switch", 2, false, 1),
        ("TL2 with Y", 2, true, 2),
    ];
    for (sn, (name, tid, y, expected)) in (0..).zip(steps) {
        let pkt = with_vp8(packet(u64::from(sn), 0, 0), &sync(sn, tid, y));
        // Go names the layer of this packet and the one after it apart, they are the same here
        assert_eq!(f.vls.select_temporal(&pkt), expected, "{name}");
        assert_eq!(f.vls.get_current().temporal, expected, "{name}");
    }

    // key frame refreshes all buffers, up-switch at it even without Y
    f.vls.set_current(layer(0, 0));
    let key = Vp8Descriptor {
        is_key_frame: true,
        ..sync(10, 0, false)
    };
    let pkt = with_vp8(packet(10, 0, 0), &key);
    assert_eq!(f.vls.select_temporal(&pkt), 2);
    assert_eq!(f.vls.get_current().temporal, 2);
}

/// A forwarder locked to layer 0/0, and packets of it: sequence number, picture and temporal layer.
fn on_lowest_layer() -> (
    Forwarder,
    impl Fn(u64, u16, u8, bool) -> PacketInfo<'static>,
) {
    let mut f = vp8();
    f.vls.set_current(layer(0, 0));
    f.vls.set_target(layer(0, 0));
    let pkt = |sn, picture, tid, is_out_of_order| PacketInfo {
        marker: true,
        is_out_of_order,
        ..with_vp8(
            packet(sn, TS.wrapping_add(u64::from(picture) * 3000), SSRC),
            &Vp8Descriptor {
                s: true,
                picture_id: picture,
                tid,
                y: false,
                is_key_frame: false,
                ..descriptor()
            },
        )
    };
    (f, pkt)
}

// forwarder_test.go:2241-2289, TestForwarderPadDroppedSlot. Go drops by the dependency descriptor.
// With the VP8 descriptor a late packet is dropped when its picture is one that was dropped before,
// so here that picture has a second packet, and it is the late one.
#[test]
fn forwarder_pad_dropped_slot() {
    let (mut f, pkt) = on_lowest_layer();
    assert!(!translate(&mut f, &pkt(10, 0, 0, false), 0).should_drop);

    // the first packet of picture 1 is on a filtered layer, its slot is taken back
    let tp = translate(&mut f, &pkt(11, 1, 2, false), 0);
    assert!(tp.should_drop);
    assert!(!tp.pad_dropped_slot);

    // a gap, the munger hands out a slot for sequence number 12
    let tp = translate(&mut f, &pkt(13, 2, 0, false), 0);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_sequence_number, 12);

    // the late packet is on a filtered layer, its slot gets padding
    let tp = translate(&mut f, &pkt(12, 1, 2, true), 0);
    assert!(tp.should_drop);
    assert!(tp.pad_dropped_slot);
    assert_eq!(tp.rtp, rtp(OutOfOrder, 11, TS + 3000));

    // an in-order drop rolls the slot back instead
    let tp = translate(&mut f, &pkt(14, 3, 2, false), 0);
    assert!(tp.should_drop);
    assert!(!tp.pad_dropped_slot);
    let tp = translate(&mut f, &pkt(15, 4, 0, false), 0);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_sequence_number, 13);
}

// forwarder_test.go:2305-2361, TestForwarderPadFilteredSlotAfterGap, "layer selector". Go puts a
// selector in front that calls one packet relevant, here the test takes that branch itself.
#[test]
fn forwarder_pad_filtered_slot_after_gap_by_the_layer_selector() {
    let (mut f, pkt) = on_lowest_layer();
    assert!(!translate(&mut f, &pkt(10, 0, 0, false), 0).should_drop);

    // 11 is lost, 12 is on a filtered layer: its slot gets padding and is not rolled back
    let relevant = VideoLayerSelectorResult {
        is_relevant: true,
        ..VideoLayerSelectorResult::default()
    };
    let mut tp = TranslationParams::default();
    f.drop_unselected(&pkt(12, 2, 2, false), relevant, &mut tp);
    assert!(tp.should_drop);
    assert!(tp.pad_dropped_slot);
    assert_eq!(tp.rtp.ext_sequence_number, 12);

    // the retransmission of 11 still has its slot. Go drops nothing here. The VP8 munger did not see
    // 12, so it knows no lost picture, and the slot of 11 gets padding
    let tp = translate(&mut f, &pkt(11, 1, 0, true), 0);
    assert_eq!(tp.rtp.ext_sequence_number, 11);
    assert!(tp.should_drop);
    assert!(tp.pad_dropped_slot);

    // the next packet follows the padded slot
    let tp = translate(&mut f, &pkt(13, 3, 0, false), 0);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_sequence_number, 13);

    // forwarder.go:2319-2320, without a gap the slot is taken back
    let mut tp = TranslationParams::default();
    f.drop_unselected(&pkt(14, 4, 2, false), relevant, &mut tp);
    assert_eq!(tp, dropped());
    let tp = translate(&mut f, &pkt(15, 5, 0, false), 0);
    assert_eq!(tp.rtp.ext_sequence_number, 14);
}

// forwarder_test.go:2305-2361, "codec munger". With the VP8 descriptor the munger forwards the first
// packet after a gap whatever its temporal layer is (codecmunger/vp8.go:245-256), so there is no
// slot to pad, and the late packet still has its own.
#[test]
fn a_vp8_packet_after_a_gap_is_forwarded_from_a_filtered_layer() {
    let (mut f, pkt) = on_lowest_layer();
    assert!(!translate(&mut f, &pkt(10, 0, 0, false), 0).should_drop);

    let tp = translate(&mut f, &pkt(12, 2, 2, false), 0);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_sequence_number, 12);

    let tp = translate(&mut f, &pkt(11, 1, 0, true), 0);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_sequence_number, 11);

    let tp = translate(&mut f, &pkt(13, 3, 0, false), 0);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_sequence_number, 13);
}

// forwarder_test.go:2659-2685, TestForwarderIsEndOfLayerFrame, the VP8 part. The others need VP9 or a
// dependency descriptor.
#[test]
fn forwarder_is_end_of_layer_frame() {
    assert!(!vp8().is_end_of_layer_frame(&packet(1, 1, SSRC)));
}

// forwarder_test.go:2729-2862, TestForwarderSimulcastTemporalLayerAfterSwitch, the VP8 case
#[test]
fn forwarder_simulcast_temporal_layer_after_switch() {
    let bitrates = [[100, 150, 200, 0], [300, 450, 600, 0], [900, 1350, 1800, 0]];
    // the VP8 temporal layer selector moves to the target on a key frame
    let target = layer(1, 2);

    let mut f = Forwarder::new(
        Kind::Video,
        ForwarderConfig {
            skip_reference_ts: true,
            disable_opportunistic_allocation: true,
            enable_start_at_desired_quality: false,
        },
    );
    f.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::OneSpatialLayerPerStream);
    f.set_max_spatial_layer(DEFAULT_MAX_LAYER_SPATIAL).unwrap();
    f.set_max_temporal_layer(DEFAULT_MAX_LAYER_TEMPORAL);
    f.set_max_published_layer(DEFAULT_MAX_LAYER_SPATIAL, NOW);
    f.set_max_temporal_layer_seen(DEFAULT_MAX_LAYER_TEMPORAL);

    // down-switched for bandwidth: was on the top layer, target is now lower
    f.last_allocation.is_deficient = true;
    f.vls.set_current(layer(2, 2));
    f.vls.set_target(target);

    // target pending (spatial switch not done yet): no higher transition
    let (_, available) = f.get_next_higher_transition(&bitrates, false).unwrap();
    assert!(!available);

    // key frame of the target spatial layer, temporal layer 0
    let pkt = with_vp8(packet(23333, TS, SSRC), &descriptor());
    let tp = translate(&mut f, &pkt, 1);
    assert!(!tp.should_drop);
    assert!(tp.is_switching);

    assert_eq!(f.current_layer(), target);
    // target reached: the next higher transition (and hence probing) is available
    let (_, available) = f.get_next_higher_transition(&bitrates, false).unwrap();
    assert!(available);
}

#[test]
fn a_deficient_track_disallows_resends_by_layer() {
    // forwarder.go:1855-1864
    let mut f = vp8();
    f.vls.set_current(layer(1, 0));
    f.vls.set_target(layer(0, 0));
    assert_eq!(f.rtx_disallowed_layers(), [false; 3]);

    // the target is below the current layer: every layer
    f.last_allocation.is_deficient = true;
    assert_eq!(f.rtx_disallowed_layers(), [true; 3]);

    // the target is above it, or the same: the layers above the current one
    f.vls.set_target(layer(2, 0));
    assert_eq!(f.rtx_disallowed_layers(), [false, false, true]);
    f.vls.set_target(layer(1, 0));
    assert_eq!(f.rtx_disallowed_layers(), [false, false, true]);

    // nothing is forwarded: every layer is above -1
    f.vls.set_current(layer(-1, -1));
    assert_eq!(f.rtx_disallowed_layers(), [true; 3]);
}
