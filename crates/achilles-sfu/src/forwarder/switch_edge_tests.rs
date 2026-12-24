//! Our own tests of a change of source, of mute and pause, and of numbers at their limits. Every
//! expected value is worked out from the Go lines named next to it.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::forwarder_tests::opus;
use super::source_switch::SwitchError;
use super::test_packets::{
    NOW, OTHER_SSRC, SECOND, SSRC, descriptor, dropped, key_frame, ntp, packet, report, with_vp8,
};
use super::{
    CodecMungerDebugState, ForwardError, Forwarder, ForwarderConfig, Kind, Mime, TranslationParams,
    VideoLayerMode,
};
use crate::buffer::{INVALID_LAYER, VideoLayer};
use crate::codec::vp8::Vp8Descriptor;
use crate::codecmunger::CodecMungerError;
use crate::packet::PacketInfo;
use crate::rtpmunger::{self, SequenceNumberOrdering, SnTs};
use crate::send_clock::SendClock;

const WRAP: u64 = 1 << 32;
const FRAME: u64 = 3000;
const LOW_TS: u64 = 500_000;
const START_SN: u16 = 40_000;
const START_TS: u32 = 0x9000_0000;

fn at(spatial: i32) -> VideoLayer {
    VideoLayer {
        spatial,
        temporal: 0,
    }
}

/// Every layer allowed and seen, layer 2 wanted, one stream per layer, nothing forwarded yet.
fn waiting() -> Forwarder {
    let mut f = Forwarder::new(
        Kind::Video,
        ForwarderConfig {
            disable_opportunistic_allocation: true,
            ..ForwarderConfig::default()
        },
    );
    f.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::OneSpatialLayerPerStream);
    f.set_max_spatial_layer(2).unwrap();
    f.set_max_temporal_layer(0);
    f.set_max_published_layer(2, NOW);
    f.vls.set_target(at(2));
    f
}

#[track_caller]
fn send(f: &mut Forwarder, pkt: &PacketInfo<'_>, layer: i32) -> TranslationParams {
    send_at(f, pkt, layer, NOW, &SendClock::new())
}

#[track_caller]
fn send_at(
    f: &mut Forwarder,
    pkt: &PacketInfo<'_>,
    layer: i32,
    now: i64,
    clock: &SendClock,
) -> TranslationParams {
    f.get_translation_params(pkt, layer, now, clock).unwrap()
}

/// Forwards one key frame of layer 0 with sequence number 1000.
fn on_low_layer(ts: u64) -> Forwarder {
    let mut f = waiting();
    let tp = send(&mut f, &key_frame(SSRC, 1000, ts), 0);
    // forwarder.go:1923-1942, the first packet keeps its numbers
    assert!(tp.is_starting && !tp.should_drop);
    assert_eq!(
        (tp.rtp.ext_sequence_number, tp.rtp.ext_timestamp),
        (1000, ts)
    );
    f
}

fn cut(ts: u64) -> u32 {
    u32::try_from(ts % WRAP).unwrap()
}

/// The outgoing sequence number and timestamp of a packet that is sent on.
#[track_caller]
fn numbers(tp: TranslationParams) -> (u64, u64) {
    assert!(!tp.should_drop);
    (tp.rtp.ext_sequence_number, tp.rtp.ext_timestamp)
}

#[test]
fn a_switch_with_both_reports_lines_the_layers_up() {
    // forwarder.go:1910-1918: layer 2 had 10_000_000 half a second after layer 0 had 500_000, so at
    // that time it had 45_000 ticks less, 9_955_000
    let mut f = on_low_layer(LOW_TS);
    f.set_ref_sender_report(0, report(ntp(0), cut(LOW_TS)));
    f.set_ref_sender_report(2, report(ntp(500_000_000), 10_000_000));

    let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 10_003_000), 2);
    assert!(tp.is_switching && !tp.is_resuming && !tp.is_starting);
    // 10_003_000 - 9_955_000 is 48_000 ticks after layer 0's report
    assert_eq!(numbers(tp), (1001, LOW_TS + 48_000));
    assert_eq!(f.current_layer(), at(2));
    let tp = send(&mut f, &key_frame(OTHER_SSRC, 78, 10_006_000), 2);
    assert_eq!(numbers(tp), (1002, LOW_TS + 51_000));

    // forwarder.go:2199-2201
    let state = f.debug_state();
    assert_eq!(state.last_ssrc, OTHER_SSRC);
    assert_eq!(state.last_reference_payload_type, 0);
    assert_eq!(state.last_switch_ext_incoming_ts, 10_003_000);
    assert_eq!(state.reference_layer_spatial, 0);
}

#[test]
fn a_report_counts_for_the_subscriber_only_after_the_switch() {
    // forwarder.go:866-871 and 875-887
    let mut f = on_low_layer(LOW_TS);
    let none = (-1, false, 0, None);
    assert_eq!(f.get_sender_report_params(), none);
    let low = report(ntp(0), cut(LOW_TS));
    f.set_ref_sender_report(0, low);
    assert_eq!(f.get_sender_report_params(), (0, false, 0, low));

    // a report of another layer is kept without an offset
    f.set_ref_sender_report(2, report(ntp(0), 10_000_000));
    assert!(!f.ref_infos[2].is_ts_offset_valid);
    send(&mut f, &key_frame(OTHER_SSRC, 77, 10_003_000), 2);
    assert_eq!(f.get_sender_report_params(), none);

    // one from before the switch does not count, the one of the switch itself does
    f.set_ref_sender_report(2, report(ntp(0), 10_002_999));
    assert_eq!(f.get_sender_report_params(), none);
    let high = report(ntp(0), 10_003_000);
    f.set_ref_sender_report(2, high);
    let offset = 10_003_000 - (LOW_TS + FRAME);
    assert_eq!(f.get_sender_report_params(), (2, false, offset, high));

    // forwarder.go:821-834, a layer no table has is ignored
    let before = f.debug_state();
    for layer in [-1, 3, i32::MIN, i32::MAX] {
        f.set_ref_sender_report(layer, high);
    }
    assert_eq!(f.debug_state(), before);

    // forwarder.go:814-816, one stream for every layer: the report of layer 0 counts,
    // here the one from before the switch with the offset it was given then
    f.ref_video_layer_mode = VideoLayerMode::MultipleSpatialLayersPerStream;
    assert_eq!(f.get_sender_report_params(), (2, true, 0, low));
    f.set_ref_sender_report(0, high);
    assert_eq!(f.get_sender_report_params(), (2, true, offset, high));

    // forwarder.go:801-803
    f.resync();
    assert_eq!(f.get_sender_report_params(), none);
}

#[test]
fn a_switch_without_a_usable_report_on_both_layers_is_refused() {
    // forwarder.go:1902-1907: no report, and a report without an NTP time, are the same
    let low = report(ntp(0), cut(LOW_TS));
    let high = report(ntp(0), 10_000_000);
    let no_time = report(0, 10_000_000);
    for (sr_low, sr_high, error) in [
        (None, None, SwitchError::UnavailableLayerRef),
        (None, high, SwitchError::UnavailableLayerRef),
        (no_time, high, SwitchError::UnavailableLayerRef),
        (low, None, SwitchError::UnavailableLayerTarget),
        (low, no_time, SwitchError::UnavailableLayerTarget),
    ] {
        let mut f = on_low_layer(LOW_TS);
        f.set_ref_sender_report(0, sr_low);
        f.set_ref_sender_report(2, sr_high);
        assert_eq!(f.get_ref_layer_rtp_timestamp(1, 0, 2), Err(error));
        let before = f.debug_state();

        let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 10_003_000), 2);
        // forwarder.go:2187, what the selector said stays in the answer
        assert_eq!(
            tp,
            TranslationParams {
                is_switching: true,
                marker: true,
                ..dropped()
            }
        );
        let after = f.debug_state();
        assert_eq!(after.vls.current_layer, at(0));
        assert_eq!(after.last_ssrc, SSRC);
        assert_eq!(after.rtp_munger, before.rtp_munger);
        assert_eq!(after.codec_munger, before.codec_munger);

        // layer 0 goes on as if nothing had happened
        let tp = send(&mut f, &key_frame(SSRC, 1001, LOW_TS + FRAME), 0);
        assert_eq!(numbers(tp), (1001, LOW_TS + FRAME));
    }
}

#[test]
fn a_refused_switch_gives_the_target_back() {
    // forwarder.go:2188 with simulcast.go:135-138 and base.go:154-157: layer 1 is the highest layer
    // seen, so its key frame makes it the target, and the rollback makes it layer 2 again
    let mut f = on_low_layer(LOW_TS);
    f.vls.set_max_seen(at(1));
    let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 10_003_000), 1);
    assert!(tp.should_drop && tp.is_switching);
    assert_eq!(f.target_layer(), at(2));
    assert_eq!(f.current_layer(), at(0));

    // with the reports the same packet moves both
    f.set_ref_sender_report(0, report(ntp(0), cut(LOW_TS)));
    f.set_ref_sender_report(1, report(ntp(0), 10_000_000));
    let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 10_003_000), 1);
    assert_eq!(numbers(tp), (1001, LOW_TS + FRAME));
    assert_eq!(f.target_layer(), at(1));
    assert_eq!(f.current_layer(), at(1));
}

#[test]
fn a_layer_that_is_behind_is_taken_up_to_fifty_milliseconds() {
    // forwarder.go:2116-2129. 4500 ticks are 0.05 s, which is not more than the threshold
    for (behind, taken) in [(0, true), (1, true), (4500, true), (4501, false)] {
        let mut f = on_low_layer(LOW_TS);
        f.set_ref_sender_report(0, report(ntp(0), cut(LOW_TS)));
        f.set_ref_sender_report(2, report(ntp(0), 10_000_000));
        let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 10_000_000 - behind), 2);
        assert_eq!(!tp.should_drop, taken, "{behind}");
        if taken {
            // :2129, and :2140-2143 for the same timestamp
            assert_eq!(numbers(tp), (1001, LOW_TS + 1), "{behind}");
        } else {
            assert_eq!(f.current_layer(), at(0));
        }
    }
}

#[test]
fn a_switch_at_the_wrap_of_the_reference_timestamp_goes_on_counting() {
    // forwarder.go:2026-2035. Layer 0 stopped 1500 ticks before its 32-bit timestamp wraps, and
    // layer 2 had 7000 then
    let last = WRAP - 1500;
    for (ticks, expected) in [
        (1499, WRAP - 1),
        (1500, WRAP),
        (1501, WRAP + 1),
        (3000, WRAP + 1500),
    ] {
        let mut f = on_low_layer(last);
        f.set_ref_sender_report(0, report(ntp(0), cut(last)));
        f.set_ref_sender_report(2, report(ntp(0), 7000));
        let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 7000 + ticks), 2);
        assert_eq!(numbers(tp), (1001, expected), "{ticks}");
    }
}

#[test]
fn a_reference_just_before_the_wrap_is_a_little_behind() {
    // forwarder.go:2033-2035: the last timestamp is 10 past the wrap, the reference 90 before it
    let last = WRAP + 10;
    let mut f = on_low_layer(last);
    f.set_ref_sender_report(0, report(ntp(0), cut(last)));
    f.set_ref_sender_report(2, report(ntp(0), 7000));
    let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 6900), 2);
    assert_eq!(numbers(tp), (1001, last + 1));

    // in the first cycle there is none to take away, so the reference is far ahead, as Go, :2033
    let mut f = on_low_layer(10);
    f.set_ref_sender_report(0, report(ntp(0), 10));
    f.set_ref_sender_report(2, report(ntp(0), 7000));
    let tp = send(&mut f, &key_frame(OTHER_SSRC, 77, 6900), 2);
    assert_eq!(numbers(tp), (1001, WRAP - 90));
}

#[test]
fn numbers_of_both_sources_pass_their_limits_around_a_switch() {
    let mut f = waiting();
    let low = WRAP - 4000;
    assert_eq!(
        numbers(send(&mut f, &key_frame(SSRC, 65_534, low), 0)),
        (65_534, low)
    );
    assert_eq!(
        numbers(send(&mut f, &key_frame(SSRC, 65_535, low + FRAME), 0)),
        (65_535, WRAP - 1000)
    );

    // layer 2 is in its third cycle of both, and its report is of the same time as layer 0's
    let high = 2 * WRAP + 0xffff_ff00;
    f.set_ref_sender_report(0, report(ntp(0), cut(low + FRAME)));
    f.set_ref_sender_report(2, report(ntp(0), cut(high)));
    let tp = send(
        &mut f,
        &key_frame(OTHER_SSRC, (3 << 16) | 65_535, high + 2000),
        2,
    );
    assert_eq!(numbers(tp), (65_536, WRAP + 1000));
    assert_eq!(tp.rtp.wire_sequence_number, 65_536);

    // the next frame of layer 2 is past both limits
    let tp = send(&mut f, &key_frame(OTHER_SSRC, 4 << 16, high + 5000), 2);
    assert_eq!(numbers(tp), (65_537, WRAP + 4000));
}

#[test]
fn reports_more_than_a_day_apart_wrap_the_product() {
    // forwarder.go:1910-1911: 110_000 s in nanoseconds times 90_000 is 9.9e18. As an int64 that is
    // -8_546_744_073_709_551_616, divided by 1e9 -8_546_744_073, and its low 32 bits are 43_190_519
    let mut f = on_low_layer(LOW_TS);
    f.set_ref_sender_report(0, report(ntp(110_000 * 1_000_000_000), 0));
    f.set_ref_sender_report(2, report(ntp(0), 0));
    assert_eq!(
        f.get_ref_layer_rtp_timestamp(43_190_519, 0, 2),
        Ok(0),
        "the offset is minus the low bits"
    );

    // a negative difference is cut towards zero: -11_111 ns is -0.99999 ticks
    let zero = NOW.cast_unsigned();
    f.set_ref_sender_report(0, report(ntp(zero), 0));
    f.set_ref_sender_report(2, report(ntp(zero + 11_111), 0));
    assert_eq!(f.get_ref_layer_rtp_timestamp(5, 0, 2), Ok(5));
}

/// The stream was started for padding, and the first packet comes two seconds later.
fn first_packet_after_a_dummy_start(clock: &SendClock) -> (Forwarder, TranslationParams) {
    let mut f = waiting();
    f.maybe_start(NOW, START_SN, START_TS);
    let state = f.debug_state();
    assert!(state.started && state.start_pending);
    assert_eq!(state.pre_start_time, Some(NOW));
    assert_eq!(state.ext_first_ts, u64::from(START_TS));
    assert_eq!(state.reference_layer_spatial, -1);

    // forwarder.go:1944-1946, a late packet does not start it
    let late = PacketInfo {
        is_out_of_order: true,
        ..key_frame(SSRC, 699, 1000)
    };
    let tp = send_at(&mut f, &late, 1, NOW + 2 * SECOND, clock);
    assert!(tp.should_drop && !tp.is_starting);
    assert!(f.start_pending);

    let tp = send_at(
        &mut f,
        &key_frame(SSRC, 700, 1000),
        1,
        NOW + 2 * SECOND,
        clock,
    );
    assert!(tp.is_starting && tp.is_resuming);
    assert_eq!(f.reference_layer_spatial, 1);
    assert!(!f.start_pending);
    // forwarder.go:1949 and 2164: the packet is the last one and the next one at once, so each number
    // of its descriptor goes up by one (codecmunger/vp8.go:106-154)
    let counted = Vp8Descriptor {
        picture_id: 13468,
        tl0_pic_idx: 234,
        key_idx: 24,
        ..descriptor()
    };
    assert_eq!(
        (tp.codec_bytes, tp.codec_bytes_len),
        counted.marshal().unwrap()
    );
    (f, tp)
}

#[test]
fn the_first_packet_after_a_dummy_start_follows_the_time_since_then() {
    // forwarder.go:2047-2070: two seconds are 180_000 ticks
    let (f, tp) = first_packet_after_a_dummy_start(&SendClock::new());
    let expected = u64::from(START_TS) + 180_000;
    assert_eq!(numbers(tp), (40_001, expected));
    assert_eq!(f.dummy_start_ts_offset, expected - 1000);
}

#[test]
fn the_first_packet_after_a_dummy_start_follows_the_send_clock() {
    // forwarder.go:2038-2046: the clock counts from 0.5 s before the dummy start
    let mut clock = SendClock::new();
    clock.on_first_packet(NOW, NOW - SECOND / 2, u64::from(START_TS) + 7, 90_000);
    let (f, tp) = first_packet_after_a_dummy_start(&clock);
    let expected = u64::from(START_TS) + 7 + 225_000;
    assert_eq!(numbers(tp), (40_001, expected));
    assert_eq!(f.dummy_start_ts_offset, expected - 1000);
}

#[test]
fn a_dummy_start_counts_once_and_not_after_a_packet() {
    // forwarder.go:2421-2424
    let mut f = waiting();
    f.maybe_start(NOW, START_SN, START_TS);
    let before = f.debug_state();
    f.maybe_start(NOW + 1, 1, 1);
    assert_eq!(f.debug_state(), before);

    let mut f = on_low_layer(LOW_TS);
    let before = f.debug_state();
    f.maybe_start(NOW, START_SN, START_TS);
    assert_eq!(f.debug_state(), before);
}

/// Layer 0 is forwarded, and the send clock knows its first packet.
fn streaming() -> (Forwarder, SendClock) {
    let f = on_low_layer(LOW_TS);
    let mut clock = SendClock::new();
    clock.on_first_packet(NOW, NOW, LOW_TS, 90_000);
    (f, clock)
}

#[test]
fn an_allocation_that_pauses_makes_the_next_packet_a_resume() {
    // forwarder.go:1769-1771 and 2071-2113. Ten seconds later 900_000 ticks are expected
    let expected = LOW_TS + 900_000;
    for (ts, sent) in [
        (expected, expected),
        // 2 s behind is not more than ResumeBehindHighThresholdSeconds
        (expected - 180_000, expected - 180_000),
        (expected - 180_001, expected),
        // ahead of the clock the packet's own time counts
        (expected + 90_000, expected + 90_000),
    ] {
        let (mut f, clock) = streaming();
        f.pause(&[0, 1, 2], &[[1, 0, 0, 0]; 3]).unwrap();
        assert_eq!(f.current_layer(), INVALID_LAYER);
        assert_eq!(f.last_ssrc, 0);

        // forwarder.go:2286-2290, nothing is counted while paused
        let before = f.debug_state();
        let tp = send_at(
            &mut f,
            &key_frame(SSRC, 1001, LOW_TS + FRAME),
            0,
            NOW,
            &clock,
        );
        assert_eq!(tp, dropped());
        assert_eq!(f.debug_state(), before);

        f.allocate_optimal(&[0], &[[1, 0, 0, 0], [0; 4], [0; 4]], true, false, NOW)
            .unwrap();
        // simulcast.go:96, a frame that is no key frame does not start it again
        let delta = with_vp8(
            packet(1299, ts - FRAME, SSRC),
            &Vp8Descriptor {
                is_key_frame: false,
                ..descriptor()
            },
        );
        let now = NOW + 10 * SECOND;
        assert_eq!(send_at(&mut f, &delta, 0, now, &clock), dropped());

        let tp = send_at(&mut f, &key_frame(SSRC, 1300, ts), 0, now, &clock);
        assert!(tp.is_resuming && tp.is_switching && !tp.is_starting);
        assert_eq!(numbers(tp), (1001, sent), "{ts}");
    }
}

#[test]
fn a_mute_of_the_publisher_makes_the_limit_of_the_resume_tighter() {
    // forwarder.go:1798-1800 and 2094-2096. 18_000 ticks are 0.2 s
    let expected = LOW_TS + 900_000;
    let now = NOW + 10 * SECOND;
    for (by_publisher, behind, sent) in [
        (true, 18_000, expected - 18_000),
        (true, 18_001, expected),
        (false, 18_001, expected - 18_001),
    ] {
        let (mut f, clock) = streaming();
        if by_publisher {
            assert!(f.pub_mute(true));
        } else {
            assert!(f.mute(true, true));
        }

        // forwarder.go:1872-1876
        let before = f.debug_state();
        for sn in 1001..1004 {
            let tp = send_at(&mut f, &key_frame(SSRC, sn, LOW_TS + FRAME), 0, NOW, &clock);
            assert_eq!(tp, dropped());
        }
        assert_eq!(f.debug_state(), before);

        if by_publisher {
            assert!(f.pub_mute(false));
        } else {
            assert!(f.mute(false, true));
        }
        let tp = send_at(
            &mut f,
            &key_frame(SSRC, 1004, expected - behind),
            0,
            now,
            &clock,
        );
        assert!(tp.is_resuming);
        assert_eq!(numbers(tp), (1001, sent), "{by_publisher} {behind}");
        // forwarder.go:2113
        assert_eq!(f.resume_behind_threshold, 0.0);
    }
}

#[test]
fn a_layer_no_table_has_changes_nothing() {
    // D-6, where Go indexes refInfos (forwarder.go:792)
    let clock = SendClock::new();
    for layer in [-1, 3, i32::MIN, i32::MAX] {
        for mut f in [waiting(), on_low_layer(LOW_TS)] {
            let before = f.debug_state();
            let answer = f.get_translation_params(&key_frame(SSRC, 1001, 1), layer, NOW, &clock);
            assert_eq!(answer, Err(ForwardError::Invalid));
            assert_eq!(f.debug_state(), before);
        }
    }

    let mut f = on_low_layer(LOW_TS);
    f.reference_layer_spatial = 3;
    let before = f.debug_state();
    let answer = f.get_translation_params(&key_frame(SSRC, 1001, 1), 0, NOW, &clock);
    assert_eq!(answer, Err(ForwardError::Invalid));
    assert_eq!(f.debug_state(), before);
}

#[test]
fn a_mute_is_answered_before_the_layer_is_looked_at() {
    // forwarder.go:1872-1876
    let clock = SendClock::new();
    let mutes: [fn(&mut Forwarder); 2] = [
        |f| assert!(f.mute(true, true)),
        |f| assert!(f.pub_mute(true)),
    ];
    for mute in mutes {
        for (layer, reference_layer) in [(3, 0), (-1, 0), (0, 3), (0, -2)] {
            let mut f = on_low_layer(LOW_TS);
            f.reference_layer_spatial = reference_layer;
            let packet = key_frame(SSRC, 1001, 1);
            let before = f.debug_state();
            let answer = f.get_translation_params(&packet, layer, NOW, &clock);
            assert_eq!(answer, Err(ForwardError::Invalid));
            assert_eq!(f.debug_state(), before);

            mute(&mut f);
            let before = f.debug_state();
            let answer = f.get_translation_params(&packet, layer, NOW, &clock);
            assert_eq!(answer, Ok(dropped()));
            assert_eq!(f.debug_state(), before);
        }
    }
}

#[test]
fn a_pause_is_answered_before_the_layer_is_looked_at() {
    // forwarder.go:2286-2290
    let clock = SendClock::new();
    for (layer, reference_layer) in [(3, 0), (-1, 0), (0, 3), (0, -2)] {
        let mut f = on_low_layer(LOW_TS);
        f.reference_layer_spatial = reference_layer;
        let packet = key_frame(SSRC, 1001, 1);
        let before = f.debug_state();
        let answer = f.get_translation_params(&packet, layer, NOW, &clock);
        assert_eq!(answer, Err(ForwardError::Invalid));
        assert_eq!(f.debug_state(), before);

        f.vls.set_target(INVALID_LAYER);
        let before = f.debug_state();
        let answer = f.get_translation_params(&packet, layer, NOW, &clock);
        assert_eq!(answer, Ok(dropped()));
        assert_eq!(f.debug_state(), before);
    }
}

#[test]
fn an_audio_layer_counts_only_where_it_becomes_the_reference() {
    let clock = SendClock::new();
    for layer in [3, -1] {
        // before the first packet, and after a dummy start
        for is_dummy in [false, true] {
            let mut f = opus();
            if is_dummy {
                f.maybe_start(NOW, START_SN, START_TS);
            }
            let before = f.debug_state();

            // forwarder.go:1924-1926 and 1944-1946
            let late = PacketInfo {
                is_out_of_order: true,
                ..packet(1000, LOW_TS, SSRC)
            };
            let answer = f.get_translation_params(&late, layer, NOW, &clock);
            assert_eq!(answer, Ok(dropped()));
            assert_eq!(f.debug_state(), before);

            // forwarder.go:1929 and 1948
            let first = packet(1000, LOW_TS, SSRC);
            let answer = f.get_translation_params(&first, layer, NOW, &clock);
            assert_eq!(answer, Err(ForwardError::Invalid));
            assert_eq!(f.debug_state(), before);
        }

        // forwarder.go:2174, the same source: the layer is not read
        let mut f = opus();
        send(&mut f, &packet(1000, LOW_TS, SSRC), 0);
        let tp = send(&mut f, &packet(1001, LOW_TS + 960, SSRC), layer);
        assert_eq!(numbers(tp), (1001, LOW_TS + 960));

        // forwarder.go:1998, another source without a reference: the layer is not read either
        let tp = send(&mut f, &packet(77, 5_000, OTHER_SSRC), layer);
        assert_eq!(numbers(tp), (1002, LOW_TS + 961));

        // forwarder.go:1892-1894, another source with one
        let mut f = opus();
        f.skip_reference_ts = false;
        send(&mut f, &packet(1000, LOW_TS, SSRC), 0);
        let before = f.debug_state();
        let tp = send(&mut f, &packet(77, 5_000, OTHER_SSRC), layer);
        assert_eq!(tp, dropped());
        assert_eq!(f.debug_state(), before);
    }
}

#[test]
fn the_reference_layer_is_held_until_its_report_comes() {
    // forwarder.go:777-798
    let mut f = waiting();
    send(&mut f, &key_frame(SSRC, 1000, LOW_TS), 2);
    assert_eq!(f.reference_layer_spatial, 2);
    f.resync();
    f.set_max_spatial_layer(0).unwrap();
    assert_eq!(f.get_max_subscribed_spatial(), 2);
    f.set_ref_sender_report(2, report(ntp(0), cut(LOW_TS)));
    assert_eq!(f.get_max_subscribed_spatial(), 0);
}

#[test]
fn a_vp8_packet_without_a_descriptor_is_an_error_and_uses_its_number() {
    // forwarder.go:2413 and codecmunger/vp8.go:157-160
    let mut f = on_low_layer(LOW_TS);
    let bare = packet(1001, LOW_TS + FRAME, SSRC);
    assert_eq!(
        f.get_translation_params(&bare, 0, NOW, &SendClock::new()),
        Err(ForwardError::CodecMunger(CodecMungerError::NotVp8))
    );
    let tp = send(&mut f, &key_frame(SSRC, 1002, LOW_TS + 2 * FRAME), 0);
    assert_eq!(numbers(tp), (1002, LOW_TS + 2 * FRAME));
}

#[test]
fn a_codec_determined_again_keeps_the_last_picture() {
    // forwarder.go:432 and codecmunger/vp8.go:64-85: the last numbers go over, the offsets do not
    let mut f = on_low_layer(LOW_TS);
    let picture = |f: &Forwarder| match f.debug_state().codec_munger {
        CodecMungerDebugState::Vp8(vp8) => (vp8.picture_id_used, vp8.ext_last_picture_id),
        CodecMungerDebugState::Null(_) => (false, -1),
    };
    assert_eq!(picture(&f), (true, 13467));
    f.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::OneSpatialLayerPerStream);
    assert_eq!(picture(&f), (true, 13467));
    assert_eq!(picture(&waiting()), (false, 0));
}

#[test]
fn an_audio_packet_loses_its_marker() {
    // as Go, forwarder.go:2229-2230
    let mut f = super::forwarder_tests::opus();
    let pkt = PacketInfo {
        marker: true,
        ..packet(5, 960, SSRC)
    };
    let tp = send(&mut f, &pkt, 0);
    assert!(!tp.should_drop && !tp.marker);
    assert!(!f.debug_state().rtp_munger.last_marker);
}

#[test]
fn padding_starts_a_stream_that_has_none() {
    // forwarder.go:2457 and 2464-2466: no layer is wanted, so the marker is forced
    let mut f = waiting();
    f.vls.set_target(INVALID_LAYER);
    let snts = f
        .get_sn_ts_for_padding(2, 0, false, NOW, START_SN, START_TS)
        .unwrap();
    let start = u64::from(START_TS);
    let expected = [40_001, 40_002].map(|ext_sequence_number| SnTs {
        ext_sequence_number,
        ext_timestamp: start,
    });
    assert_eq!(snts, expected);
    assert_eq!(f.pre_start_time, Some(NOW));
    assert_eq!(f.wire_sequence_number(40_001), 40_001);

    // with a layer wanted, and a frame open, there is none (rtpmunger.go:293-296)
    let mut f = waiting();
    let open = PacketInfo {
        marker: false,
        ..key_frame(SSRC, 1000, LOW_TS)
    };
    send(&mut f, &open, 0);
    assert_eq!(
        f.get_sn_ts_for_padding(2, 0, false, NOW, START_SN, START_TS),
        Err(ForwardError::RtpMunger(
            rtpmunger::Error::PaddingNotOnFrameBoundary
        ))
    );
}

#[test]
fn blank_frames_follow_the_send_clock() {
    // forwarder.go:2487-2497: a second later the clock expects 90_000 ticks more, and rtpmunger.go
    // adds one frame of 3000 for the first number
    let (mut f, clock) = streaming();
    let (snts, frame_end_needed) = f
        .get_sn_ts_for_blank_frames(30, 2, NOW + SECOND, &clock, START_SN, START_TS)
        .unwrap();
    assert!(!frame_end_needed);
    assert_eq!(
        snts,
        [(1001, 93_000), (1002, 96_000)].map(|(ext_sequence_number, ticks)| SnTs {
            ext_sequence_number,
            ext_timestamp: LOW_TS + ticks,
        })
    );
}

#[test]
fn a_late_packet_keeps_its_slot_on_a_deficient_track_as_padding() {
    // forwarder.go:2344 and 2369-2371
    let mut f = on_low_layer(LOW_TS);
    send(&mut f, &key_frame(SSRC, 1002, LOW_TS + FRAME), 0);
    f.vls.set_current(at(1));
    f.vls.set_target(at(0));
    let late = key_frame(SSRC, 1001, LOW_TS);
    // the higher layer goes on until the track is deficient
    assert!(!send(&mut f, &late, 1).should_drop);
    f.last_allocation.is_deficient = true;
    let tp = send(&mut f, &late, 1);
    assert!(tp.should_drop && tp.pad_dropped_slot);
    assert_eq!(tp.rtp.sn_ordering, SequenceNumberOrdering::OutOfOrder);
    assert_eq!(tp.rtp.ext_sequence_number, 1001);
}
