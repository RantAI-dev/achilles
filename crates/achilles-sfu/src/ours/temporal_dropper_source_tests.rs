//! A change of source under one outgoing stream. Every expected value is worked out by hand from
//! `pkg/sfu/forwarder.go:2163-2164`, `rtpmunger.go:135-142` and `codecmunger/vp8.go:131-154`
//! (LiveKit v1.14.1, `8a74bad9`).

use super::*;

/// One incoming source: its SSRC and what is added to its timestamps.
#[derive(Debug, Clone, Copy)]
struct Source {
    ssrc: u32,
    ts_base: u64,
}

/// The one [`In::info`] makes packets of.
const A: Source = Source {
    ssrc: 7,
    ts_base: 1_000_000,
};
const B: Source = Source {
    ssrc: 8,
    ts_base: 9_000_000_000,
};
const C: Source = Source {
    ssrc: 9,
    ts_base: 5_000_000,
};

/// What goes out for one forwarded packet.
#[derive(Debug, PartialEq, Eq)]
struct Sent {
    sn: u64,
    ts: u64,
    pid: u16,
    tl0: u8,
    key_idx: u8,
}

fn out(sn: u64, ts: u64, pid: u16, tl0: u8, key_idx: u8) -> Option<Sent> {
    Some(Sent {
        sn,
        ts,
        pid,
        tl0,
        key_idx,
    })
}

fn from_source(packet: In, source: Source, payload: &[u8]) -> PacketInfo<'_> {
    PacketInfo {
        ssrc: source.ssrc,
        ext_timestamp: source.ts_base + u64::from(packet.pid) * 3000,
        ..packet.info(payload)
    }
}

fn switch(d: &mut TemporalDropper, first: In, source: Source, ts_advance: u64) -> bool {
    let payload = first.payload();
    d.switch_source(&from_source(first, source, &payload), ts_advance)
}

/// Sends a packet of a source with these numbers and no payload.
fn pad(d: &mut TemporalDropper, packet: In, source: Source) -> TranslationParams {
    d.on_packet(&from_source(packet, source, &[])).unwrap()
}

/// `None` for a dropped packet.
fn forward(d: &mut TemporalDropper, packet: In, source: Source) -> Option<Sent> {
    let payload = packet.payload();
    let tp = d.on_packet(&from_source(packet, source, &payload)).unwrap();
    if tp.should_drop {
        return None;
    }
    let mut outgoing = tp.codec_header().to_vec();
    outgoing.extend_from_slice(payload.get(tp.incoming_header_size..).unwrap());
    let vp8 = Vp8Descriptor::parse(&outgoing).unwrap();
    out(
        tp.rtp.wire_sequence_number,
        tp.rtp.ext_timestamp,
        vp8.picture_id,
        vp8.tl0_pic_idx,
        vp8.key_idx,
    )
}

fn with_key_idx(packet: In, key_idx: u8) -> In {
    In {
        key_idx: Some(key_idx),
        ..packet
    }
}

/// A dropper that has forwarded the key frame 5000 of the first source: picture 200,
/// TL0PICIDX 50, key index 3, outgoing timestamp 1,600,000.
fn on_first_source(target: i32) -> TemporalDropper {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(target);
    let first = with_key_idx(key(5000, 200, 50), 3);
    assert_eq!(forward(&mut d, first, A), out(5000, 1_600_000, 200, 50, 3));
    d
}

/// The key frame the second source begins with, far below in numbers and far off in time.
fn second_key() -> In {
    with_key_idx(key(40, 3000, 9), 17)
}

#[test]
fn every_number_goes_on_over_a_switch_and_back() {
    let mut d = on_first_source(2);
    let a = with_key_idx(pic(5001, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));

    assert!(switch(&mut d, second_key(), B, 3000));
    assert_eq!(
        forward(&mut d, second_key(), B),
        out(5002, 1_606_000, 202, 52, 4)
    );
    let b = with_key_idx(pic(41, 3001, 0, 10), 17);
    assert_eq!(forward(&mut d, b, B), out(5003, 1_609_000, 203, 53, 4));
    let b = with_key_idx(pic(42, 3002, 0, 11), 18);
    assert_eq!(forward(&mut d, b, B), out(5004, 1_612_000, 204, 54, 5));

    // back to the first source, which went on in the meantime
    let again = with_key_idx(key(5100, 250, 70), 9);
    assert!(switch(&mut d, again, A, 6000));
    assert_eq!(forward(&mut d, again, A), out(5005, 1_618_000, 205, 55, 6));
    let a = with_key_idx(pic(5101, 251, 0, 71), 9);
    assert_eq!(forward(&mut d, a, A), out(5006, 1_621_000, 206, 56, 6));
}

#[test]
fn of_two_switches_without_a_packet_the_last_one_counts() {
    let mut d = on_first_source(2);
    assert!(switch(&mut d, second_key(), B, 3000));
    let third = with_key_idx(key(900, 77, 200), 30);
    assert!(switch(&mut d, third, C, 6000));
    assert_eq!(forward(&mut d, third, C), out(5001, 1_606_000, 201, 51, 4));
}

#[test]
fn a_switch_after_dropped_padding_starts_a_new_filter() {
    let mut d = on_first_source(2);
    assert_eq!(padding(&mut d, pic(5001, 200, 0, 50)), dropped());

    assert!(switch(&mut d, second_key(), B, 3000));
    assert_eq!(
        forward(&mut d, second_key(), B),
        out(5001, 1_603_000, 201, 51, 4)
    );
    let b = with_key_idx(pic(41, 3001, 0, 10), 17);
    assert_eq!(forward(&mut d, b, B), out(5002, 1_606_000, 202, 52, 4));
    // below every number of the first source, and still taken out without a hole
    assert_eq!(pad(&mut d, pic(42, 3001, 0, 10), B), dropped());
    let b = with_key_idx(pic(43, 3002, 0, 11), 17);
    assert_eq!(forward(&mut d, b, B), out(5003, 1_609_000, 203, 53, 4));
}

#[test]
fn a_switch_takes_the_layer_of_its_key_frame() {
    let mut d = on_first_source(2);
    // a step down is waiting for the end of a frame
    d.set_target_temporal(0);
    assert_eq!(d.current_temporal(), 2);
    let first = key(40, 3000, 9);
    assert!(switch(&mut d, first, B, 3000));
    // simulcast.go:127
    assert_eq!((d.current_temporal(), d.target_temporal()), (0, 0));

    for i in 0..12 {
        let got = forward(&mut d, picture(first, i), B);
        if i % 4 == 0 {
            let k = i / 4;
            let ts = 1_603_000 + 3000 * u64::from(i);
            let tl0 = 51 + u8::try_from(k).unwrap();
            assert_eq!(got, out(5001 + u64::from(k), ts, 201 + k, tl0, 0));
        } else {
            assert_eq!(got, None);
        }
    }
}

#[test]
fn late_packets_of_the_new_source_go_out_from_its_key_frame_on() {
    let mut d = on_first_source(2);
    assert!(switch(&mut d, second_key(), B, 3000));
    assert_eq!(
        forward(&mut d, second_key(), B),
        out(5001, 1_603_000, 201, 51, 4)
    );
    // 41 and 42 are missing
    let b = with_key_idx(pic(43, 3003, 0, 12), 17);
    assert_eq!(forward(&mut d, b, B), out(5004, 1_612_000, 204, 54, 4));
    let b = with_key_idx(pic(42, 3002, 0, 11), 17).late();
    assert_eq!(forward(&mut d, b, B), out(5003, 1_609_000, 203, 53, 4));

    // rtpmunger.go:210-215: the range map starts at the key frame of the switch
    let before = with_key_idx(pic(39, 2999, 0, 8), 17).late();
    assert_eq!(forward(&mut d, before, B), None);
}

#[test]
fn a_late_key_frame_is_not_a_switch_point() {
    let mut d = on_first_source(2);
    assert!(!switch(&mut d, second_key().late(), B, 3000));

    // the first source goes on
    let a = with_key_idx(pic(5001, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));

    // the next key frame in order is one
    let next = with_key_idx(key(50, 3010, 19), 18);
    assert!(switch(&mut d, next, B, 3000));
    assert_eq!(forward(&mut d, next, B), out(5002, 1_606_000, 202, 52, 4));
}

#[test]
fn a_switch_without_a_key_frame_changes_nothing() {
    let mut d = on_first_source(2);
    assert_eq!(padding(&mut d, pic(5001, 200, 0, 50)), dropped());

    assert!(!switch(&mut d, pic(41, 3001, 0, 10), B, 3000));
    let payload = second_key().payload();
    assert!(!d.switch_source(&from_source(second_key(), B, &[]), 3000));
    let bare = PacketInfo {
        vp8: None,
        ..from_source(second_key(), B, &payload)
    };
    assert!(!d.switch_source(&bare, 3000));

    // the first source goes on, with its filter
    let a = with_key_idx(pic(5002, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));
}

#[test]
fn a_source_that_starts_again_without_a_key_frame_waits_for_one() {
    let mut d = on_first_source(2);
    let a = with_key_idx(pic(5001, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));

    // the same layer goes on under another SSRC
    let before = format!("{d:?}");
    for i in 0..5_u16 {
        let b = with_key_idx(pic(40 + u64::from(i), 3000 + i, 0, 9), 17);
        assert!(!switch(&mut d, b, B, 3000));
        assert_eq!(format!("{d:?}"), before);
    }
    // it is about the start only
    assert!(!d.needs_key_frame());

    let first = with_key_idx(key(45, 3005, 14), 18);
    assert!(switch(&mut d, first, B, 18_000));
    assert_eq!(forward(&mut d, first, B), out(5002, 1_621_000, 202, 52, 4));
    let b = with_key_idx(pic(46, 3006, 0, 15), 18);
    assert_eq!(forward(&mut d, b, B), out(5003, 1_624_000, 203, 53, 4));
}

#[test]
fn a_new_source_may_use_the_numbers_of_the_one_before() {
    let mut d = on_first_source(2);
    let a = with_key_idx(pic(5001, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));

    let first = with_key_idx(key(5000, 3000, 9), 17);
    assert!(switch(&mut d, first, B, 3000));
    assert_eq!(forward(&mut d, first, B), out(5002, 1_606_000, 202, 52, 4));
    let b = with_key_idx(pic(5001, 3001, 0, 10), 17);
    assert_eq!(forward(&mut d, b, B), out(5003, 1_609_000, 203, 53, 4));
    // and a copy is one of the new source
    assert_eq!(forward(&mut d, b.late(), B), None);

    // before the start too, with and without the call
    for call in [true, false] {
        let mut d = TemporalDropper::new();
        assert_eq!(forward(&mut d, pic(40, 201, 0, 51), A), None);
        assert!(!call || switch(&mut d, second_key(), B, 3000));
        assert_eq!(
            forward(&mut d, second_key(), B),
            out(40, B.ts_base + 9_000_000, 3000, 9, 17)
        );
    }
}

#[test]
fn a_refused_switch_leaves_the_window_of_received_numbers() {
    let mut d = on_first_source(2);
    // 5001 is missing
    let a = with_key_idx(pic(5002, 202, 0, 52), 3);
    assert_eq!(forward(&mut d, a, A), out(5002, 1_606_000, 202, 52, 3));
    let late = with_key_idx(pic(5001, 201, 0, 51), 3).late();
    assert_eq!(forward(&mut d, late, A), out(5001, 1_603_000, 201, 51, 3));

    let before = format!("{d:?}");
    assert!(!switch(&mut d, pic(9000, 3001, 0, 10), B, 3000));
    assert_eq!(forward(&mut d, late, A), None);
    assert_eq!(format!("{d:?}"), before);

    // 5003 was asked about, not received
    assert!(!switch(&mut d, pic(5003, 3001, 0, 10), A, 3000));
    let a = with_key_idx(pic(5003, 203, 0, 53), 3);
    assert_eq!(forward(&mut d, a, A), out(5003, 1_609_000, 203, 53, 3));
}

#[test]
fn a_switch_before_the_start_leaves_the_start_to_the_first_key_frame() {
    let mut d = TemporalDropper::new();
    assert_eq!(padding(&mut d, pic(7000, 200, 0, 50)), dropped());
    assert_eq!(forward(&mut d, pic(7001, 201, 0, 51), A), None);

    assert!(switch(&mut d, second_key(), B, 3000));
    assert!(d.needs_key_frame());
    assert_eq!(
        forward(&mut d, second_key(), B),
        out(40, B.ts_base + 9_000_000, 3000, 9, 17)
    );
    // the filter of the source before would not take this one out
    assert_eq!(pad(&mut d, pic(41, 3000, 0, 9), B), dropped());
    let b = with_key_idx(pic(42, 3001, 0, 10), 17);
    assert_eq!(
        forward(&mut d, b, B),
        out(41, B.ts_base + 9_003_000, 3001, 10, 17)
    );
}

#[test]
fn the_timestamp_moves_forward_by_the_advance() {
    // forwarder.go:2140-2144: a step that is not above zero as an i64 becomes 1
    for (ts_advance, step) in [
        (0, 1),
        (1, 1),
        (1 << 40, 1 << 40),
        (u64::MAX >> 1, u64::MAX >> 1),
        (1 << 63, 1),
        (u64::MAX, 1),
    ] {
        let mut d = on_first_source(2);
        assert!(switch(&mut d, second_key(), B, ts_advance));
        let ts = 1_600_000 + step;
        assert_eq!(forward(&mut d, second_key(), B), out(5001, ts, 201, 51, 4));
        let b = with_key_idx(pic(41, 3001, 0, 10), 17);
        assert_eq!(forward(&mut d, b, B), out(5002, ts + 3000, 202, 52, 4));
    }
}

#[test]
fn picture_ids_go_on_between_sources_of_7_and_15_bits() {
    let mut d = TemporalDropper::new();
    let short = |sn, pid, tl0| In {
        long: false,
        ..pic(sn, pid, 0, tl0)
    };
    let short_key = |sn, pid, tl0| In {
        long: false,
        ..key(sn, pid, tl0)
    };
    let pid = |sent: Option<Sent>| sent.map(|s| (s.sn, s.pid, s.tl0));

    assert_eq!(
        pid(forward(&mut d, short_key(5000, 126, 50), A)),
        Some((5000, 126, 50))
    );
    assert_eq!(
        pid(forward(&mut d, short(5001, 127, 51), A)),
        Some((5001, 127, 51))
    );

    let long_key = key(40, 3000, 9);
    assert!(switch(&mut d, long_key, B, 3000));
    assert_eq!(pid(forward(&mut d, long_key, B)), Some((5002, 128, 52)));
    assert_eq!(
        pid(forward(&mut d, pic(41, 3001, 0, 10), B)),
        Some((5003, 129, 53))
    );

    assert!(switch(&mut d, short_key(5100, 3, 80), A, 3000));
    assert_eq!(
        pid(forward(&mut d, short_key(5100, 3, 80), A)),
        Some((5004, 130, 54))
    );
    assert_eq!(
        pid(forward(&mut d, short(5101, 4, 81), A)),
        Some((5005, 131, 55))
    );
}

#[test]
fn packets_of_the_source_before_are_dropped_and_counted() {
    let mut d = on_first_source(2);
    assert!(switch(&mut d, second_key(), B, 3000));
    assert_eq!(
        forward(&mut d, second_key(), B),
        out(5001, 1_603_000, 201, 51, 4)
    );
    let b = with_key_idx(pic(41, 3001, 0, 10), 17);
    assert_eq!(forward(&mut d, b, B), out(5002, 1_606_000, 202, 52, 4));
    assert_eq!(d.counters(), DropperCounters::default());

    // above and below the numbers of the active source
    for sn in [5002, 20] {
        let a = with_key_idx(pic(sn, 202, 0, 52), 3);
        assert_eq!(forward(&mut d, a, A), None);
    }
    assert_eq!(d.counters(), DropperCounters { other_source: 2 });

    let b = with_key_idx(pic(42, 3002, 0, 11), 17);
    assert_eq!(forward(&mut d, b, B), out(5003, 1_609_000, 203, 53, 4));
}

#[test]
fn padding_of_the_source_before_does_not_reach_the_filter() {
    let mut d = on_first_source(2);
    let first = with_key_idx(key(9000, 3000, 9), 17);
    assert!(switch(&mut d, first, B, 3000));
    assert_eq!(forward(&mut d, first, B), out(5001, 1_603_000, 201, 51, 4));
    let b = with_key_idx(pic(9001, 3001, 0, 10), 17);
    assert_eq!(forward(&mut d, b, B), out(5002, 1_606_000, 202, 52, 4));

    assert_eq!(pad(&mut d, pic(9500, 200, 0, 50), A), dropped());
    assert_eq!(d.counters(), DropperCounters { other_source: 1 });

    let b = with_key_idx(pic(9002, 3002, 0, 11), 17);
    assert_eq!(forward(&mut d, b, B), out(5003, 1_609_000, 203, 53, 4));
    let b = with_key_idx(pic(9003, 3003, 0, 12), 17);
    assert_eq!(forward(&mut d, b, B), out(5004, 1_612_000, 204, 54, 4));
    // and padding of the active source is still taken out
    assert_eq!(pad(&mut d, pic(9004, 3003, 0, 12), B), dropped());
    let b = with_key_idx(pic(9005, 3004, 0, 13), 17);
    assert_eq!(forward(&mut d, b, B), out(5005, 1_615_000, 205, 55, 4));
}

#[test]
fn after_a_refused_switch_no_packet_of_that_source_goes_out() {
    let mut d = on_first_source(2);
    assert!(!switch(&mut d, second_key().late(), B, 3000));
    assert_eq!(forward(&mut d, second_key().late(), B), None);
    for sn in [41, 42] {
        let b = with_key_idx(pic(sn, 3001, 0, 10), 17);
        assert_eq!(forward(&mut d, b, B), None);
    }
    assert_eq!(d.counters(), DropperCounters { other_source: 3 });

    let a = with_key_idx(pic(5001, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));
}

#[test]
fn without_a_switch_no_packet_of_another_source_goes_out() {
    let mut d = on_first_source(2);
    assert_eq!(forward(&mut d, second_key(), B), None);
    let b = with_key_idx(pic(41, 3001, 0, 10), 17);
    assert_eq!(forward(&mut d, b, B), None);
    assert_eq!(pad(&mut d, pic(42, 3001, 0, 10), B), dropped());
    assert_eq!(d.counters(), DropperCounters { other_source: 3 });

    let a = with_key_idx(pic(5001, 201, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5001, 1_603_000, 201, 51, 3));
}

#[test]
fn the_padding_counters_add_up_over_the_sources() {
    let counted = |exclude_range, sn_adjustment| padding_filter::Counters {
        exclude_range,
        sn_adjustment,
    };
    let mut d = TemporalDropper::new();
    assert_eq!(d.padding_counters(), counted(0, 0));

    // before the start: said to be in order though it is below 7005
    assert_eq!(pad(&mut d, pic(7005, 200, 0, 50), A), dropped());
    assert_eq!(pad(&mut d, pic(7003, 200, 0, 50), A), dropped());
    assert_eq!(d.padding_counters(), counted(1, 0));

    // 41 is missing, and 101 excluded ranges push it out of the history of 100
    assert!(switch(&mut d, second_key(), B, 3000));
    assert!(forward(&mut d, second_key(), B).is_some());
    for i in 0..101_u16 {
        let sn = 42 + 2 * u64::from(i);
        assert_eq!(pad(&mut d, pic(sn, 3000, 0, 9), B), dropped());
        assert!(forward(&mut d, pic(sn + 1, 3002 + i, 0, 9), B).is_some());
    }
    let late = pic(41, 3001, 0, 9).late();
    assert_eq!(forward(&mut d, late, B), None);
    assert_eq!(d.padding_counters(), counted(1, 1));

    // a refused switch adds nothing, a switch keeps the sum
    assert!(!switch(&mut d, pic(10, 77, 0, 200), C, 3000));
    assert_eq!(d.padding_counters(), counted(1, 1));
    let third = key(900, 77, 200);
    assert!(switch(&mut d, third, C, 3000));
    assert_eq!(d.padding_counters(), counted(1, 1));
    assert!(forward(&mut d, third, C).is_some());
    assert_eq!(pad(&mut d, pic(905, 77, 0, 200), C), dropped());
    assert_eq!(pad(&mut d, pic(903, 77, 0, 200), C), dropped());
    assert_eq!(d.padding_counters(), counted(2, 1));
}

#[test]
fn padding_before_the_start_belongs_to_its_own_source() {
    let mut d = TemporalDropper::new();
    assert_eq!(pad(&mut d, pic(7000, 200, 0, 50), A), dropped());

    assert_eq!(
        forward(&mut d, second_key(), B),
        out(40, B.ts_base + 9_000_000, 3000, 9, 17)
    );
    assert_eq!(pad(&mut d, pic(41, 3000, 0, 9), B), dropped());
    let b = with_key_idx(pic(42, 3001, 0, 10), 17);
    assert_eq!(
        forward(&mut d, b, B),
        out(41, B.ts_base + 9_003_000, 3001, 10, 17)
    );
    assert_eq!(d.counters(), DropperCounters::default());
}

#[test]
fn the_last_outgoing_timestamp_moves_with_packets_in_order_only() {
    let mut d = TemporalDropper::new();
    assert_eq!(d.last_outgoing_timestamp(), None);
    // not a key frame, so nothing starts
    assert_eq!(forward(&mut d, pic(4999, 199, 0, 49), A), None);
    assert_eq!(d.last_outgoing_timestamp(), None);

    let first = with_key_idx(key(5000, 200, 50), 3);
    assert_eq!(forward(&mut d, first, A), out(5000, 1_600_000, 200, 50, 3));
    assert_eq!(d.last_outgoing_timestamp(), Some(1_600_000));
    // 5001 is missing
    let a = with_key_idx(pic(5002, 202, 0, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5002, 1_606_000, 202, 51, 3));
    assert_eq!(d.last_outgoing_timestamp(), Some(1_606_000));
    let late = with_key_idx(pic(5001, 201, 0, 51), 3).late();
    assert_eq!(forward(&mut d, late, A), out(5001, 1_603_000, 201, 51, 3));
    assert_eq!(d.last_outgoing_timestamp(), Some(1_606_000));

    // the step down waits for the end of this frame, the next one is dropped
    d.set_target_temporal(0);
    let a = with_key_idx(pic(5003, 203, 2, 51), 3);
    assert_eq!(forward(&mut d, a, A), out(5003, 1_609_000, 203, 51, 3));
    let a = with_key_idx(pic(5004, 204, 2, 51), 3);
    assert_eq!(forward(&mut d, a, A), None);
    assert_eq!(d.last_outgoing_timestamp(), Some(1_609_000));

    assert!(switch(&mut d, second_key(), B, 3000));
    assert_eq!(d.last_outgoing_timestamp(), Some(1_609_000));
    assert_eq!(
        forward(&mut d, second_key(), B),
        out(5004, 1_612_000, 204, 52, 4)
    );
    assert_eq!(d.last_outgoing_timestamp(), Some(1_612_000));
}
