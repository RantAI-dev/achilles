//! Every expected value is worked out by hand from the Go lines named beside it (LiveKit v1.14.1,
//! `8a74bad9`, under `pkg/sfu/`).

#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::*;
use crate::codec::vp8::Vp8Descriptor;
use SequenceNumberOrdering::{Contiguous, Gap, OutOfOrder};

#[path = "temporal_dropper_copy_tests.rs"]
mod copies;
#[path = "temporal_dropper_source_tests.rs"]
mod source;

/// One incoming packet. The payload is built from it and parsed again, as the caller does.
#[derive(Debug, Clone, Copy)]
struct In {
    sn: u64,
    pid: u16,
    /// The picture id has 15 bits.
    long: bool,
    tl0: u8,
    tid: u8,
    sync: bool,
    /// The first packet of its picture.
    first: bool,
    key: bool,
    marker: bool,
    late: bool,
    key_idx: Option<u8>,
}

/// A picture of one packet, 15-bit picture id.
fn pic(sn: u64, pid: u16, tid: u8, tl0: u8) -> In {
    In {
        sn,
        pid,
        long: true,
        tl0,
        tid,
        sync: false,
        first: true,
        key: false,
        marker: true,
        late: false,
        key_idx: None,
    }
}

fn key(sn: u64, pid: u16, tl0: u8) -> In {
    In {
        key: true,
        ..pic(sn, pid, 0, tl0)
    }
}

impl In {
    fn sync(self) -> Self {
        Self { sync: true, ..self }
    }

    fn late(self) -> Self {
        Self { late: true, ..self }
    }

    fn payload(&self) -> Vec<u8> {
        let flags = if self.key_idx.is_some() { 0xf0 } else { 0xe0 };
        let mut bytes = vec![if self.first { 0x90 } else { 0x80 }, flags];
        let [high, low] = self.pid.to_be_bytes();
        if self.long {
            bytes.push(0x80 | high);
        }
        bytes.extend([
            low,
            self.tl0,
            (self.tid << 6) | (u8::from(self.sync) << 5) | self.key_idx.unwrap_or(0),
            u8::from(!self.key),
            0xaa,
            0xbb,
        ]);
        bytes
    }

    fn timestamp(&self) -> u64 {
        1_000_000 + u64::from(self.pid) * 3000
    }

    fn info<'a>(&self, payload: &'a [u8]) -> PacketInfo<'a> {
        PacketInfo {
            ext_sequence_number: self.sn,
            ext_timestamp: self.timestamp(),
            ssrc: 7,
            payload_type: 96,
            marker: self.marker,
            payload,
            spatial: -1,
            temporal: -1,
            is_key_frame: false,
            vp8: None,
            is_out_of_order: self.late,
            arrival: 0,
        }
        .with_vp8()
        .unwrap()
    }
}

fn params(d: &mut TemporalDropper, packet: In) -> TranslationParams {
    d.on_packet(&packet.info(&packet.payload())).unwrap()
}

/// What the subscriber gets for one packet.
#[derive(Debug, PartialEq, Eq)]
enum Out {
    Sent { sn: u64, pid: u16, tl0: u8 },
    Dropped,
    Padded { sn: u64 },
}

fn sent(sn: u64, pid: u16, tl0: u8) -> Out {
    Out::Sent { sn, pid, tl0 }
}

/// Sends the packet through, rebuilds the outgoing payload as the caller does and reads it back.
fn send(d: &mut TemporalDropper, packet: In) -> Out {
    let tp = params(d, packet);
    outcome(&tp, packet)
}

fn outcome(tp: &TranslationParams, packet: In) -> Out {
    if tp.should_drop {
        assert_eq!((tp.incoming_header_size, tp.codec_header().len()), (0, 0));
        return if tp.pad_dropped_slot {
            Out::Padded {
                sn: tp.rtp.ext_sequence_number,
            }
        } else {
            Out::Dropped
        };
    }
    assert!(!tp.pad_dropped_slot);
    assert_eq!(tp.rtp.ext_timestamp, packet.timestamp());
    assert_eq!(tp.marker, packet.marker);

    let incoming = packet.payload();
    let mut outgoing = tp.codec_header().to_vec();
    outgoing.extend_from_slice(incoming.get(tp.incoming_header_size..).unwrap());
    let vp8 = Vp8Descriptor::parse(&outgoing).unwrap();
    // the picture itself follows the new descriptor untouched
    assert_eq!(
        outgoing.get(vp8.header_size..),
        Some([u8::from(!packet.key), 0xaa, 0xbb].as_slice())
    );
    assert_eq!(
        (vp8.tid, vp8.y, vp8.s, vp8.is_key_frame),
        (packet.tid, packet.sync, packet.first, packet.key)
    );
    // codecmunger/vp8.go:182 and 297
    assert_eq!(vp8.m, vp8.picture_id > 127);
    sent(tp.rtp.ext_sequence_number, vp8.picture_id, vp8.tl0_pic_idx)
}

/// A dropper that has forwarded the key frame 100, picture 200, TL0PICIDX 50.
fn started(target: i32) -> TemporalDropper {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(target);
    assert_eq!(send(&mut d, key(100, 200, 50)), sent(100, 200, 50));
    d
}

/// The layers of a stream with three of them, picture by picture.
const LAYERS: [u8; 4] = [0, 2, 1, 2];

/// Picture `i` of a stream of one packet per picture that begins with the key frame `first`.
fn picture(first: In, i: u16) -> In {
    let id_bits = if first.long { 0x7fff } else { 0x7f };
    In {
        sn: first.sn + u64::from(i),
        pid: (first.pid + i) & id_bits,
        tl0: first.tl0.wrapping_add(u8::try_from(i / 4).unwrap()),
        tid: *LAYERS.get(usize::from(i % 4)).unwrap(),
        key: i == 0,
        ..first
    }
}

#[test]
fn nothing_is_forwarded_before_the_first_key_frame() {
    let mut d = TemporalDropper::new();
    let dropped = TranslationParams {
        should_drop: true,
        ..TranslationParams::default()
    };
    // simulcast.go:158-159, forwarder.go:2314-2329
    for i in 0..3 {
        assert_eq!(params(&mut d, pic(97 + i, 197, 0, 49)), dropped);
    }
    assert!(d.needs_key_frame());
    assert_eq!(d.current_temporal(), -1);

    // forwarder.go:1930: the numbers start at those of the key frame, so nothing was counted
    let tp = params(&mut d, key(103, 200, 50));
    assert_eq!(
        tp.rtp,
        TranslationParamsRtp {
            sn_ordering: Contiguous,
            ext_sequence_number: 103,
            ext_timestamp: 1_600_000,
            wire_sequence_number: 103,
        }
    );
    // picture id 200 in 15 bits, TL0PICIDX 50, layer 0
    assert_eq!(tp.codec_header(), [0x90, 0xe0, 0x80, 200, 50, 0]);
    assert_eq!((tp.incoming_header_size, tp.marker), (6, true));
    assert!(!tp.should_drop && !tp.pad_dropped_slot);
    assert!(!d.needs_key_frame());
    // forwarder.go:1931, codecmunger/vp8.go:106-129: the munger knows which fields the stream has
    let state = d.codec_munger.get_state();
    assert!(state.picture_id_used && state.tl0_pic_idx_used && state.tid_used);
    assert!(!state.key_idx_used);

    assert_eq!(send(&mut d, pic(104, 201, 0, 51)), sent(104, 201, 51));
    assert_eq!(send(&mut d, pic(105, 202, 0, 52)), sent(105, 202, 52));
}

#[test]
fn a_late_key_frame_does_not_start_the_stream() {
    // forwarder.go:1924-1926 and 2175-2188
    let mut d = TemporalDropper::new();
    let late = params(&mut d, key(103, 200, 50).late());
    assert!(late.should_drop && !late.pad_dropped_slot);
    assert!(d.needs_key_frame());
    assert_eq!((d.current_temporal(), d.target_temporal()), (-1, 2));

    assert_eq!(send(&mut d, key(110, 210, 60)), sent(110, 210, 60));
}

#[test]
fn a_packet_from_before_the_key_frame_stays_dropped() {
    // rtpmunger.go:127 and 210-215: the range map starts at the key frame
    let mut d = started(2);
    assert_eq!(send(&mut d, pic(99, 199, 0, 49).late()), Out::Dropped);
    assert_eq!(send(&mut d, pic(101, 201, 0, 51)), sent(101, 201, 51));
}

#[test]
fn the_highest_target_forwards_every_packet_unchanged() {
    let mut d = TemporalDropper::new();
    assert_eq!(d.target_temporal(), 2);
    let first = key(100, 200, 50);
    for i in 0..40 {
        let packet = picture(first, i);
        assert_eq!(
            send(&mut d, packet),
            sent(packet.sn, packet.pid, packet.tl0)
        );
        // temporallayerselector/vp8.go:52-54, the key frame goes straight to the target
        assert_eq!(d.current_temporal(), 2);
    }
}

#[test]
fn target_0_forwards_layer_0_without_a_gap() {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(0);
    let first = key(100, 200, 50);
    let mut next = 0_u16;
    for i in 0..40 {
        let out = send(&mut d, picture(first, i));
        if i % 4 != 0 {
            // forwarder.go:2399-2405
            assert_eq!(out, Out::Dropped);
            continue;
        }
        // Each drop adds one to both offsets, rtpmunger.go:160-165 and codecmunger/vp8.go:272.
        // TL0PICIDX counts layer 0 only and needs no offset.
        let tl0 = 50 + u8::try_from(next).unwrap();
        assert_eq!(out, sent(100 + u64::from(next), 200 + next, tl0));
        next += 1;
    }
    assert_eq!((next, d.current_temporal()), (10, 0));
}

#[test]
fn target_1_forwards_layers_0_and_1() {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(1);
    let first = key(100, 200, 50);
    let mut next = 0_u16;
    for i in 0..40 {
        let packet = picture(first, i);
        let out = send(&mut d, packet);
        if packet.tid == 2 {
            assert_eq!(out, Out::Dropped);
        } else {
            assert_eq!(out, sent(100 + u64::from(next), 200 + next, packet.tl0));
            next += 1;
        }
    }
    assert_eq!(next, 20);
}

#[test]
fn a_dropped_picture_of_many_packets_counts_once() {
    let mut d = started(0);
    // codecmunger/vp8.go:262-273: one picture id for three sequence numbers
    let start = In {
        marker: false,
        ..pic(101, 201, 2, 50)
    };
    assert_eq!(send(&mut d, start), Out::Dropped);
    let middle = In {
        sn: 102,
        first: false,
        ..start
    };
    assert_eq!(send(&mut d, middle), Out::Dropped);
    let end = In {
        sn: 103,
        marker: true,
        ..middle
    };
    assert_eq!(send(&mut d, end), Out::Dropped);

    // 104 - 3 and 202 - 1, and the next one is contiguous for the receiver too
    let tp = params(&mut d, pic(104, 202, 0, 51));
    assert_eq!(
        (tp.rtp.sn_ordering, tp.rtp.ext_sequence_number),
        (Contiguous, 101)
    );
    assert_eq!(tp.codec_header(), [0x90, 0xe0, 0x80, 201, 51, 0]);
}

#[test]
fn a_step_down_waits_for_the_end_of_the_frame() {
    let mut d = started(2);
    let start = In {
        marker: false,
        ..pic(101, 201, 2, 50)
    };
    assert_eq!(send(&mut d, start), sent(101, 201, 50));

    // temporallayerselector/vp8.go:59-63: the rest of the picture still goes out
    d.set_target_temporal(0);
    let middle = In {
        sn: 102,
        first: false,
        ..start
    };
    assert_eq!(send(&mut d, middle), sent(102, 201, 50));
    assert_eq!((d.current_temporal(), d.target_temporal()), (2, 0));
    let end = In {
        sn: 103,
        marker: true,
        ..middle
    };
    assert_eq!(send(&mut d, end), sent(103, 201, 50));
    assert_eq!(d.current_temporal(), 0);

    assert_eq!(send(&mut d, pic(104, 202, 1, 50)), Out::Dropped);
    assert_eq!(send(&mut d, pic(105, 203, 0, 51)), sent(104, 202, 51));
}

#[test]
fn a_step_up_takes_one_layer_at_a_sync_frame() {
    let mut d = started(0);
    d.set_target_temporal(2);
    // temporallayerselector/vp8.go:55-57: the next layer only, and only with the sync bit
    assert_eq!(send(&mut d, pic(101, 201, 2, 50).sync()), Out::Dropped);
    assert_eq!(send(&mut d, pic(102, 202, 1, 50)), Out::Dropped);
    let second_packet = In {
        first: false,
        ..pic(103, 202, 1, 50).sync()
    };
    assert_eq!(send(&mut d, second_packet), Out::Dropped);
    assert_eq!(d.current_temporal(), 0);

    // offsets 3 and 2: three packets of two pictures were dropped
    assert_eq!(
        send(&mut d, pic(104, 203, 1, 50).sync()),
        sent(101, 201, 50)
    );
    assert_eq!(d.current_temporal(), 1);
    assert_eq!(send(&mut d, pic(105, 204, 2, 50)), Out::Dropped);
    assert_eq!(
        send(&mut d, pic(106, 205, 2, 50).sync()),
        sent(102, 202, 50)
    );
    assert_eq!(d.current_temporal(), 2);
    assert_eq!(send(&mut d, pic(107, 206, 2, 50)), sent(103, 203, 50));
}

#[test]
fn a_step_up_takes_every_layer_at_a_key_frame() {
    let mut d = started(0);
    d.set_target_temporal(2);
    assert_eq!(send(&mut d, pic(101, 201, 2, 50)), Out::Dropped);
    // temporallayerselector/vp8.go:52-54
    assert_eq!(send(&mut d, key(102, 202, 51)), sent(101, 201, 51));
    assert_eq!(d.current_temporal(), 2);
    assert_eq!(send(&mut d, pic(103, 203, 2, 51)), sent(102, 202, 51));
}

#[test]
fn a_key_frame_above_the_target_starts_at_its_own_layer() {
    // simulcast.go:127, then temporallayerselector/vp8.go:59-63
    let mut d = TemporalDropper::new();
    d.set_target_temporal(0);
    let first = In {
        tid: 1,
        marker: false,
        ..key(100, 200, 50)
    };
    assert_eq!(send(&mut d, first), sent(100, 200, 50));
    assert_eq!(d.current_temporal(), 1);
    let end = In {
        sn: 101,
        first: false,
        key: false,
        marker: true,
        ..first
    };
    assert_eq!(send(&mut d, end), sent(101, 200, 50));
    assert_eq!(d.current_temporal(), 0);
    assert_eq!(send(&mut d, pic(102, 201, 1, 50)), Out::Dropped);
}

#[test]
fn a_target_outside_the_layers_is_moved_to_the_nearest() {
    let mut d = TemporalDropper::new();
    for (asked, target) in [(-1, 0), (0, 0), (1, 1), (2, 2), (3, 2), (i32::MIN, 0)] {
        d.set_target_temporal(asked);
        assert_eq!(d.target_temporal(), target);
    }
}

#[test]
fn a_lost_packet_leaves_the_same_gap() {
    let mut d = started(0);
    assert_eq!(send(&mut d, pic(101, 201, 2, 50)), Out::Dropped);
    // 102 and 103 are lost. rtpmunger.go:177-182: 104 - 1
    let tp = params(&mut d, pic(104, 204, 0, 51));
    assert_eq!((tp.rtp.sn_ordering, tp.rtp.ext_sequence_number), (Gap, 103));
    assert!(!tp.should_drop && !tp.pad_dropped_slot);
    assert_eq!(tp.codec_header(), [0x90, 0xe0, 0x80, 203, 51, 0]);
    assert_eq!(send(&mut d, pic(105, 205, 0, 52)), sent(104, 204, 52));
}

#[test]
fn a_picture_above_the_target_goes_out_when_it_follows_a_gap() {
    // codecmunger/vp8.go:245-256 and 279-284: the forwarder does not pad this slot, it forwards
    // the whole picture, because it cannot know which layer the lost packet had
    let mut d = started(0);
    let start = In {
        marker: false,
        ..pic(102, 202, 2, 50)
    };
    assert_eq!(send(&mut d, start), sent(102, 202, 50));
    let end = In {
        sn: 103,
        first: false,
        marker: true,
        ..start
    };
    assert_eq!(send(&mut d, end), sent(103, 202, 50));
    // the exemption is for that picture only
    assert_eq!(send(&mut d, pic(104, 203, 1, 50)), Out::Dropped);
    assert_eq!(send(&mut d, pic(105, 204, 0, 51)), sent(104, 203, 51));
}

#[test]
fn a_late_packet_of_a_forwarded_layer_gets_its_old_number() {
    let mut d = started(0);
    assert_eq!(send(&mut d, pic(101, 201, 2, 50)), Out::Dropped);
    // 102 is missing
    assert_eq!(send(&mut d, pic(103, 203, 0, 52)), sent(102, 202, 52));
    assert_eq!(send(&mut d, pic(104, 204, 2, 52)), Out::Dropped);
    assert_eq!(send(&mut d, pic(105, 205, 0, 53)), sent(103, 203, 53));

    // rtpmunger.go:210-240 and codecmunger/vp8.go:166-199: the offsets of its time, 1 and 1
    let late = pic(102, 202, 0, 51).late();
    let tp = params(&mut d, late);
    assert_eq!(tp.rtp.sn_ordering, OutOfOrder);
    assert_eq!(outcome(&tp, late), sent(101, 201, 51));
    assert_eq!(tp.rtp.wire_sequence_number, 101);

    // and the stream goes on where it was
    assert_eq!(send(&mut d, pic(106, 206, 0, 54)), sent(104, 204, 54));
}

#[test]
fn a_late_packet_of_a_dropped_picture_is_padded() {
    let mut d = started(0);
    let start = In {
        marker: false,
        ..pic(101, 201, 2, 50)
    };
    assert_eq!(send(&mut d, start), Out::Dropped);
    // 102, the end of picture 201, is missing, so its slot 101 stays open for the receiver
    assert_eq!(send(&mut d, pic(103, 202, 0, 51)), sent(102, 201, 51));

    // codecmunger/vp8.go:227-236 keeps a dropped picture out of the cache, :167-170 misses it,
    // and forwarder.go:2406-2408 asks for the empty packet
    let end = In {
        sn: 102,
        first: false,
        marker: true,
        ..start
    };
    let tp = params(&mut d, end.late());
    assert_eq!(
        tp.rtp,
        TranslationParamsRtp {
            sn_ordering: OutOfOrder,
            ext_sequence_number: 101,
            ext_timestamp: 1_603_000,
            wire_sequence_number: 101,
        }
    );
    assert_eq!(outcome(&tp, end.late()), Out::Padded { sn: 101 });
}

#[test]
fn a_second_copy_is_dropped() {
    let mut d = started(0);
    assert_eq!(send(&mut d, pic(101, 201, 2, 50)), Out::Dropped);
    assert_eq!(send(&mut d, pic(102, 202, 0, 51)), sent(101, 201, 51));
    // the same number again, once as the newest one and once as the slot closed before it
    assert_eq!(send(&mut d, pic(102, 202, 0, 51)), Out::Dropped);
    assert_eq!(send(&mut d, pic(101, 201, 2, 50).late()), Out::Dropped);
    assert_eq!(send(&mut d, pic(103, 203, 0, 52)), sent(102, 202, 52));
}

#[test]
fn picture_ids_of_7_bits_stay_continuous_over_their_wrap() {
    // codecmunger/vp8.go:477-492 unwraps 127 -> 0 to 128, and :286 and 297 keep 15 bits of the
    // unwrapped id, so the outgoing id goes on to 128 in 15 bits. 300 pictures wrap three times.
    let mut d = TemporalDropper::new();
    d.set_target_temporal(0);
    let first = In {
        long: false,
        ..key(100, 120, 50)
    };
    for i in 0..300 {
        let out = send(&mut d, picture(first, i));
        if i % 4 == 0 {
            let k = i / 4;
            let tl0 = 50 + u8::try_from(k).unwrap();
            assert_eq!(out, sent(100 + u64::from(k), 120 + k, tl0));
        } else {
            assert_eq!(out, Out::Dropped);
        }
    }
}

#[test]
fn picture_ids_of_15_bits_stay_continuous_over_their_wrap() {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(0);
    let first = key(100, 32_760, 250);
    for i in 0..80 {
        let out = send(&mut d, picture(first, i));
        if i % 4 == 0 {
            // codecmunger/vp8.go:286: 32,767 is followed by 0, and TL0PICIDX wraps at 255
            let k = i / 4;
            let tl0 = 250_u8.wrapping_add(u8::try_from(k).unwrap());
            assert_eq!(out, sent(100 + u64::from(k), (32_760 + k) & 0x7fff, tl0));
        } else {
            assert_eq!(out, Out::Dropped);
        }
    }

    // After the wrap the id fits 7 bits, so the descriptor is one byte shorter, vp8.go:297 and 307.
    // Picture 80 is number 20 of the outgoing ones: id 12, TL0PICIDX 14.
    let tp = params(&mut d, picture(first, 80));
    assert_eq!(tp.incoming_header_size, 6);
    assert_eq!(tp.codec_header(), [0x90, 0xe0, 12, 14, 0]);
}

#[test]
fn sequence_numbers_stay_continuous_over_65535() {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(0);
    let first = key(65_530, 200, 50);
    for i in 0..80 {
        let tp = params(&mut d, picture(first, i));
        assert_eq!(tp.should_drop, i % 4 != 0);
        if i % 4 == 0 {
            // the wire number counts on over the wrap, the transport takes its rollover from it
            let sn = 65_530 + u64::from(i / 4);
            assert_eq!(
                (tp.rtp.ext_sequence_number, tp.rtp.wire_sequence_number),
                (sn, sn)
            );
        }
    }
}

#[test]
fn a_stream_that_starts_after_a_wrap_starts_below_65536_on_the_wire() {
    let mut d = TemporalDropper::new();
    d.set_target_temporal(0);
    let first = key(70_000, 200, 50);
    for i in 0..12 {
        let tp = params(&mut d, picture(first, i));
        if i % 4 == 0 {
            let k = u64::from(i / 4);
            // 70,000 - 65,536 = 4,464
            assert_eq!(
                (tp.rtp.ext_sequence_number, tp.rtp.wire_sequence_number),
                (70_000 + k, 4_464 + k)
            );
        }
    }
}

#[test]
fn a_packet_without_a_descriptor_is_an_error_and_leaves_its_slot_open() {
    // codecmunger/vp8.go:159-161 and forwarder.go:2413: no rollback and no empty packet
    let not_vp8 = Err(DropperError::CodecMunger(CodecMungerError::NotVp8));
    let mut d = started(0);
    let packet = pic(101, 201, 0, 51);
    let payload = packet.payload();
    let bare = PacketInfo {
        vp8: None,
        ..packet.info(&payload)
    };
    assert_eq!(d.on_packet(&bare), not_vp8);
    assert_eq!(d.current_temporal(), 0);

    let tp = params(&mut d, pic(102, 202, 0, 52));
    assert_eq!(
        (tp.rtp.sn_ordering, tp.rtp.ext_sequence_number),
        (Contiguous, 102)
    );

    // before the start it is dropped like any other packet that is not a key frame
    let mut d = TemporalDropper::new();
    assert!(d.on_packet(&bare).unwrap().should_drop);
}

#[test]
fn padding_right_after_a_packet_is_dropped_and_leaves_no_gap() {
    // rtpmunger.go:243-256 and forwarder.go:2212-2213
    let mut d = started(2);
    let padding = PacketInfo {
        marker: false,
        ..pic(101, 200, 0, 50).info(&[])
    };
    let tp = d.on_packet(&padding).unwrap();
    assert!(tp.should_drop && !tp.pad_dropped_slot);
    assert_eq!(send(&mut d, pic(102, 201, 0, 51)), sent(101, 201, 51));
}

#[test]
fn padding_after_a_gap_is_dropped_and_late_padding_goes_out() {
    // buffer_base.go:933-962: padding in order never reaches the forwarder, also after a gap
    let mut d = started(2);
    // a step down is waiting, and padding does not move the layer even with a marker
    d.set_target_temporal(0);
    d.current_temporal = 2;
    assert_eq!(padding(&mut d, pic(103, 200, 0, 50)), dropped());
    assert_eq!(d.current_temporal(), 2);

    // Late padding goes on. The munger never saw 101 to 103, so to it 102 follows a gap,
    // rtpmunger.go:173-182 and forwarder.go:2220-2224.
    let tp = padding(&mut d, pic(102, 200, 0, 50).late());
    assert_eq!((tp.rtp.sn_ordering, tp.rtp.ext_sequence_number), (Gap, 102));
    assert!(!tp.should_drop && !tp.pad_dropped_slot && tp.marker);
    assert_eq!((tp.incoming_header_size, tp.codec_bytes_len), (0, 0));
    assert!(tp.codec_header().is_empty());
    assert_eq!(d.current_temporal(), 2);
}

/// The answer to a packet the padding filter keeps from the forwarder.
fn dropped() -> TranslationParams {
    TranslationParams {
        should_drop: true,
        ..TranslationParams::default()
    }
}

/// Sends a packet with these numbers and no payload.
fn padding(d: &mut TemporalDropper, packet: In) -> TranslationParams {
    d.on_packet(&packet.info(&[])).unwrap()
}

#[test]
fn a_late_packet_behind_padding_still_goes_out() {
    let mut d = started(2);
    let padding = PacketInfo {
        marker: false,
        ..pic(102, 200, 0, 50).info(&[])
    };
    d.on_packet(&padding).unwrap();
    assert_eq!(send(&mut d, pic(103, 202, 0, 52)), sent(102, 202, 52));
    assert_eq!(
        send(&mut d, pic(101, 201, 0, 51).late()),
        sent(101, 201, 51)
    );
}

#[test]
fn a_late_packet_behind_padding_goes_out_at_every_target() {
    for target in 0..=2 {
        let mut d = started(target);
        assert_eq!(padding(&mut d, pic(102, 200, 0, 50)), dropped());
        assert_eq!(send(&mut d, pic(103, 202, 0, 52)), sent(102, 202, 52));
        assert_eq!(
            send(&mut d, pic(101, 201, 0, 51).late()),
            sent(101, 201, 51)
        );
        assert_eq!(send(&mut d, pic(104, 203, 0, 53)), sent(103, 203, 53));
    }
}

#[test]
fn two_paddings_after_a_gap_are_both_dropped() {
    let mut d = started(2);
    // 101 is missing
    assert_eq!(padding(&mut d, pic(102, 200, 0, 50)), dropped());
    assert_eq!(padding(&mut d, pic(103, 200, 0, 50)), dropped());
    assert_eq!(send(&mut d, pic(104, 202, 0, 52)), sent(102, 202, 52));
    assert_eq!(
        send(&mut d, pic(101, 201, 0, 51).late()),
        sent(101, 201, 51)
    );
    assert_eq!(send(&mut d, pic(105, 203, 0, 53)), sent(103, 203, 53));
}

#[test]
fn late_padding_goes_out_with_and_without_a_gap_before_it() {
    // with: 101 is still missing when the padding 102 arrives
    let mut d = started(2);
    assert_eq!(send(&mut d, pic(103, 202, 0, 52)), sent(103, 202, 52));
    let tp = padding(&mut d, pic(102, 200, 0, 50).late());
    assert_eq!(
        (
            tp.should_drop,
            tp.rtp.sn_ordering,
            tp.rtp.ext_sequence_number
        ),
        (false, OutOfOrder, 102)
    );
    assert_eq!(
        send(&mut d, pic(101, 201, 0, 51).late()),
        sent(101, 201, 51)
    );

    // without: 101 is here
    let mut d = started(2);
    assert_eq!(send(&mut d, pic(101, 201, 0, 51)), sent(101, 201, 51));
    assert_eq!(send(&mut d, pic(103, 202, 0, 52)), sent(103, 202, 52));
    let tp = padding(&mut d, pic(102, 200, 0, 50).late());
    assert_eq!(
        (
            tp.should_drop,
            tp.rtp.sn_ordering,
            tp.rtp.ext_sequence_number
        ),
        (false, OutOfOrder, 102)
    );
    assert_eq!(send(&mut d, pic(104, 203, 0, 53)), sent(104, 203, 53));
}

#[test]
fn late_padding_behind_dropped_padding_leaves_no_hole() {
    let mut d = started(2);
    assert_eq!(padding(&mut d, pic(102, 200, 0, 50)), dropped());
    // rtpmunger.go:243-253: next after the munger's highest, so the munger closes the slot itself
    let tp = padding(&mut d, pic(101, 200, 0, 50).late());
    assert!(tp.should_drop && !tp.pad_dropped_slot);
    assert_eq!(send(&mut d, pic(103, 201, 0, 51)), sent(101, 201, 51));
}

#[test]
fn a_packet_older_than_the_padding_history_is_dropped() {
    // buffer_base.go:970-985 and :275, a history of 100 excluded ranges
    for (paddings, late, refused) in [(100_u16, sent(101, 201, 51), 0), (101, Out::Dropped, 1)] {
        let mut d = started(2);
        // 101 is missing
        for i in 0..paddings {
            let sn = 102 + 2 * u64::from(i);
            assert_eq!(padding(&mut d, pic(sn, 200, 0, 50)), dropped());
            assert_eq!(
                send(&mut d, pic(sn + 1, 202 + i, 0, 50)),
                sent(102 + u64::from(i), 202 + i, 50)
            );
        }
        assert_eq!(send(&mut d, pic(101, 201, 0, 51).late()), late);
        assert_eq!(
            d.padding_filter.debug_state().counters.sn_adjustment,
            refused
        );
    }
}

#[test]
fn padding_leaves_no_hole_over_the_wraps() {
    // the first number and its wire number, before a wrap of u64 and of the 16 bits on the wire
    for (first, wire) in [(u64::MAX - 3, 65_532), (65_533, 65_533)] {
        let mut d = TemporalDropper::new();
        let tp = params(&mut d, key(first, 200, 50));
        assert_eq!(tp.rtp.wire_sequence_number, wire);
        for k in 1..6_u16 {
            // a padding-only packet before every media packet
            let sn = first.wrapping_add(2 * u64::from(k));
            assert_eq!(
                padding(&mut d, pic(sn.wrapping_sub(1), 200, 0, 50)),
                dropped()
            );
            let tp = params(&mut d, pic(sn, 200 + k, 0, 50));
            assert_eq!(
                (
                    tp.should_drop,
                    tp.rtp.ext_sequence_number,
                    tp.rtp.wire_sequence_number
                ),
                (false, first.wrapping_add(u64::from(k)), wire + u64::from(k))
            );
        }
    }
}

#[test]
fn dropped_padding_leaves_no_hole_in_a_run_with_one_loss() {
    // Picture 13 is lost. Its slot stays open for the receiver, and no other one does.
    // At target 0 and 1 picture 14 follows the gap and is forwarded.
    let at_0 = vec![100, 101, 102, 103, 105, 106, 107, 108, 109, 110, 111];
    let at_1: Vec<u64> = (100..=120).filter(|&sn| sn != 107).collect();
    let at_2: Vec<u64> = (100..140).filter(|&sn| sn != 113).collect();
    for (target, expected) in [(0, at_0), (1, at_1), (2, at_2)] {
        let mut d = TemporalDropper::new();
        d.set_target_temporal(target);
        let first = key(100, 200, 50);
        let mut sn = first.sn;
        let mut out = Vec::new();
        for i in 0..40 {
            if i % 5 == 3 {
                assert_eq!(padding(&mut d, pic(sn, 200, 0, 50)), dropped());
                sn += 1;
            }
            let packet = In {
                sn,
                ..picture(first, i)
            };
            sn += 1;
            if i == 13 {
                continue;
            }
            let tp = params(&mut d, packet);
            if !tp.should_drop || tp.pad_dropped_slot {
                out.push(tp.rtp.wire_sequence_number);
            }
        }
        assert_eq!(out, expected, "target {target}");
    }
}

#[test]
fn numbers_at_the_limits_do_not_panic() {
    let payload = pic(0, 0, 0, 0).payload();
    let descriptor = Vp8Descriptor {
        i: true,
        m: true,
        picture_id: u16::MAX,
        l: true,
        tl0_pic_idx: u8::MAX,
        t: true,
        tid: u8::MAX,
        k: true,
        key_idx: u8::MAX,
        header_size: usize::MAX,
        ..Vp8Descriptor::default()
    };
    let numbers = [0, 1, u64::MAX / 2, u64::MAX / 2 + 1, u64::MAX - 1, u64::MAX];
    for start in numbers {
        for temporal in [i32::MIN, -1, 0, i32::MAX] {
            let mut d = TemporalDropper::new();
            for (i, sn) in [start].into_iter().chain(numbers).enumerate() {
                for payload in [payload.as_slice(), &[]] {
                    for vp8 in [Some(descriptor.clone()), None] {
                        // each number comes four times, and the window would let one of them through
                        d.received = ReceivedWindow::new();
                        d.set_target_temporal(i32::try_from(i % 3).unwrap());
                        let pkt = PacketInfo {
                            ext_sequence_number: sn,
                            ext_timestamp: sn,
                            ssrc: 7,
                            payload_type: 96,
                            marker: i % 2 == 0,
                            payload,
                            spatial: -1,
                            temporal,
                            is_key_frame: i % 3 == 0,
                            vp8,
                            is_out_of_order: false,
                            arrival: 0,
                        };
                        if let Ok(tp) = d.on_packet(&pkt) {
                            assert!(tp.codec_header().len() <= MAX_HEADER_SIZE);
                        }
                    }
                }
            }
            assert!(!d.needs_key_frame());
        }
    }
}
