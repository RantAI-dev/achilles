//! A second copy of a packet, and a packet too old to say whether it is one. LiveKit drops both in
//! its receive bucket (`pkg/bucket/bucket.go`, `set`, of `mediatransportutil`), before its forwarder.

use super::*;

/// The packet is dropped and the dropper is the same as before it.
fn leaves_no_trace(d: &mut TemporalDropper, packet: In, payload: &[u8]) {
    let before = format!("{d:?}");
    assert_eq!(d.on_packet(&packet.info(payload)).unwrap(), dropped());
    assert_eq!(format!("{d:?}"), before);
}

/// A second copy, or a packet that is too old.
fn refuse(d: &mut TemporalDropper, packet: In) {
    leaves_no_trace(d, packet.late(), &packet.payload());
}

#[test]
fn a_second_copy_of_a_late_packet_is_dropped() {
    let mut d = started(0);
    assert_eq!(send(&mut d, pic(101, 201, 2, 50)), Out::Dropped);
    // 102 is missing
    assert_eq!(send(&mut d, pic(103, 203, 0, 52)), sent(102, 202, 52));
    let late = pic(102, 202, 0, 51);
    assert_eq!(send(&mut d, late.late()), sent(101, 201, 51));
    refuse(&mut d, late);
    refuse(&mut d, late);
    assert_eq!(send(&mut d, pic(104, 204, 0, 53)), sent(103, 203, 53));
}

#[test]
fn a_copy_of_a_packet_that_came_in_order_is_dropped() {
    let mut d = started(2);
    refuse(&mut d, key(100, 200, 50));
    let first = pic(101, 201, 0, 51);
    assert_eq!(send(&mut d, first), sent(101, 201, 51));
    // of the newest packet, and of an older one
    refuse(&mut d, first);
    assert_eq!(send(&mut d, pic(102, 202, 0, 52)), sent(102, 202, 52));
    refuse(&mut d, first);
    assert_eq!(send(&mut d, pic(103, 203, 0, 53)), sent(103, 203, 53));
}

#[test]
fn a_copy_of_a_dropped_packet_is_dropped() {
    let mut d = started(0);
    let start = In {
        marker: false,
        ..pic(101, 201, 2, 50)
    };
    assert_eq!(send(&mut d, start), Out::Dropped);
    refuse(&mut d, start);
    // 102, the end of picture 201, comes late and its slot is filled once
    assert_eq!(send(&mut d, pic(103, 202, 0, 51)), sent(102, 201, 51));
    let end = In {
        sn: 102,
        first: false,
        marker: true,
        ..start
    };
    assert_eq!(send(&mut d, end.late()), Out::Padded { sn: 101 });
    refuse(&mut d, end);
    refuse(&mut d, start);
}

#[test]
fn a_copy_of_a_padding_only_packet_is_dropped() {
    let mut d = started(2);
    let in_order = pic(101, 200, 0, 50);
    assert_eq!(padding(&mut d, in_order), dropped());
    leaves_no_trace(&mut d, in_order.late(), &[]);

    // 102 is missing, comes late without a payload and goes out, once
    assert_eq!(send(&mut d, pic(103, 201, 0, 51)), sent(102, 201, 51));
    let late = pic(102, 200, 0, 50).late();
    let tp = padding(&mut d, late);
    assert_eq!((tp.should_drop, tp.rtp.ext_sequence_number), (false, 101));
    leaves_no_trace(&mut d, late, &[]);
}

#[test]
fn a_copy_of_a_packet_from_before_the_start_is_dropped() {
    let mut d = TemporalDropper::new();
    assert_eq!(padding(&mut d, pic(97, 197, 0, 49)), dropped());
    leaves_no_trace(&mut d, pic(97, 197, 0, 49).late(), &[]);
    assert_eq!(send(&mut d, pic(98, 198, 0, 49)), Out::Dropped);
    refuse(&mut d, pic(98, 198, 0, 49));
    assert_eq!(send(&mut d, key(99, 200, 50)), sent(98, 200, 50));
}

#[test]
fn a_copy_after_the_16_bit_wrap_is_dropped() {
    let mut d = TemporalDropper::new();
    assert_eq!(send(&mut d, key(65_534, 200, 50)), sent(65_534, 200, 50));
    let before = pic(65_535, 201, 0, 51);
    assert_eq!(send(&mut d, before), sent(65_535, 201, 51));
    // 65,536, number 0 on the wire, is missing
    assert_eq!(send(&mut d, pic(65_537, 203, 0, 53)), sent(65_537, 203, 53));
    let late = pic(65_536, 202, 0, 52);
    assert_eq!(send(&mut d, late.late()), sent(65_536, 202, 52));
    refuse(&mut d, late);
    refuse(&mut d, before);
}

/// A dropper that misses 101 and has forwarded every other packet from 100 to `highest`.
fn without_101(highest: u16) -> TemporalDropper {
    let mut d = started(2);
    for sn in 102..=highest {
        assert_eq!(
            send(&mut d, pic(sn.into(), 100 + sn, 0, 50)),
            sent(sn.into(), 100 + sn, 50)
        );
    }
    d
}

#[test]
fn the_last_number_inside_the_window_goes_out() {
    let mut d = without_101(1124);
    let late = pic(101, 201, 0, 51);
    assert_eq!(send(&mut d, late.late()), sent(101, 201, 51));
    refuse(&mut d, late);
}

#[test]
fn a_number_older_than_the_window_is_dropped() {
    let mut d = without_101(1125);
    refuse(&mut d, pic(101, 201, 0, 51));
    assert_eq!(send(&mut d, pic(1126, 1226, 0, 52)), sent(1126, 1226, 52));
}

#[test]
fn after_a_jump_past_the_window_an_old_number_is_dropped() {
    let mut d = started(2);
    // 101 to 1130 are missing
    let far = pic(1131, 231, 0, 60);
    assert_eq!(send(&mut d, far), sent(1131, 231, 60));
    refuse(&mut d, pic(101, 201, 0, 51));
    refuse(&mut d, far);
    // one from inside the jump still goes out
    assert_eq!(
        send(&mut d, pic(1130, 230, 0, 59).late()),
        sent(1130, 230, 59)
    );
    assert_eq!(send(&mut d, pic(1132, 232, 0, 61)), sent(1132, 232, 61));
}
