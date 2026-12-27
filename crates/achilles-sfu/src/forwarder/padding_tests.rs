//! Translated from `pkg/sfu/forwarder_test.go`: padding, blank frames and the missing sender report.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::forwarder_tests::{disable, layer, opus, vp8};
use super::test_packets::{NOW, SSRC, descriptor, packet, translate, with_vp8};
use super::{Forwarder, SenderReport};
use crate::buffer::INVALID_LAYER;
use crate::codec::vp8::Vp8Descriptor;
use crate::rtpmunger::SnTs;
use crate::send_clock::SendClock;

/// Not used by a stream that has started, so any number shows a mistake.
const UNUSED_SN: u16 = 1;
const UNUSED_TS: u32 = 2;

const TS: u64 = 0xab_cdef;

/// Forwards one key frame packet without a marker, sequence number 23333.
fn locked(vp8_descriptor: &Vp8Descriptor) -> Forwarder {
    let mut f = vp8();
    f.vls.set_target(layer(0, 1));
    f.vls.set_current(INVALID_LAYER);

    // send it through so that forwarder locks onto stream
    translate(
        &mut f,
        &with_vp8(packet(23333, TS, SSRC), vp8_descriptor),
        0,
    );
    f
}

fn padding(f: &mut Forwarder, num: usize) -> Vec<SnTs> {
    f.get_sn_ts_for_padding(num, 0, false, NOW, UNUSED_SN, UNUSED_TS)
        .unwrap()
}

fn blank_frames(f: &mut Forwarder, num: usize) -> (Vec<SnTs>, bool) {
    f.get_sn_ts_for_blank_frames(30, num, NOW, &SendClock::new(), UNUSED_SN, UNUSED_TS)
        .unwrap()
}

// forwarder_test.go:100-109, TestForwarderSetRefSenderReportNil
#[test]
fn forwarder_set_ref_sender_report_nil() {
    let mut f = opus();
    f.last_ssrc = 1234; // makes layer 0 the reference layer

    let sr = Some(SenderReport {
        rtp_timestamp: 1000,
        rtp_timestamp_ext: 1000,
        ..SenderReport::default()
    });
    f.set_ref_sender_report(0, sr);

    f.set_ref_sender_report(0, None);
    assert_eq!(f.ref_infos[0].sender_report, sr);
}

// forwarder_test.go:2363-2428, TestForwarderGetSnTsForPadding
#[test]
fn forwarder_get_sn_ts_for_padding() {
    let mut f = locked(&descriptor());

    // pause stream and get padding, it should still work
    disable(&mut f);

    // Go's frame rate of 0 keeps the timestamp
    let expected = |first: u64| -> Vec<SnTs> {
        (first..first + 5)
            .map(|ext_sequence_number| SnTs {
                ext_sequence_number,
                ext_timestamp: TS,
            })
            .collect()
    };

    // should get back frame end needed as the last packet did not have RTP marker set
    assert_eq!(padding(&mut f, 5), expected(23334));

    // now that there is a marker, timestamp should jump on first padding when asked again
    assert_eq!(padding(&mut f, 5), expected(23339));
}

// forwarder_test.go:2430-2505, TestForwarderGetSnTsForBlankFrames
#[test]
fn forwarder_get_sn_ts_for_blank_frames() {
    let mut f = locked(&descriptor());

    // should get back frame end needed as the last packet did not have RTP marker set
    let num_blank_frames = 6;
    let (snts, frame_end_needed) = blank_frames(&mut f, num_blank_frames);
    assert!(frame_end_needed);

    // there should be one more than RTPBlankFramesMax as one would have been allocated to end previous frame
    let expected: Vec<SnTs> = (0..7)
        .map(|i| SnTs {
            ext_sequence_number: 23333 + i + 1,
            // first blank frame should have same timestamp as last frame as end frame is synthesized
            ext_timestamp: if i == 0 {
                TS
            } else {
                // +1 here due to expected time stamp bumpint by at least one so that time stamp is always moving ahead
                TS + 1 + (i * 90_000).div_ceil(30)
            },
        })
        .collect();
    assert_eq!(snts, expected);

    // now that there is a marker, timestamp should jump on first padding when asked again
    // also number of padding should be RTPBlankFramesMax
    let last_ts = snts.last().unwrap().ext_timestamp;
    let expected: Vec<SnTs> = (0..6)
        .map(|i| SnTs {
            ext_sequence_number: 23333 + 7 + i + 1,
            // +1 here due to expected time stamp bumpint by at least one so that time stamp is always moving ahead
            ext_timestamp: last_ts + 1 + ((i + 1) * 90_000).div_ceil(30),
        })
        .collect();
    assert_eq!(blank_frames(&mut f, num_blank_frames), (expected, false));
}

// forwarder_test.go:2507-2585, TestForwarderGetPaddingVP8
#[test]
fn forwarder_get_padding_vp8() {
    let mut f = locked(&Vp8Descriptor {
        tid: 13,
        ..descriptor()
    });

    // getting padding with frame end needed, should repeat the last picture id
    let expected = Vp8Descriptor {
        first_byte: 16,
        ..descriptor()
    };
    let header = f.get_padding(true).unwrap();
    assert_eq!((header.bytes, header.len), expected.marshal().unwrap());

    // getting padding with no frame end needed, should get next picture id
    let expected = Vp8Descriptor {
        first_byte: 16,
        picture_id: 13468,
        tl0_pic_idx: 234,
        key_idx: 24,
        ..descriptor()
    };
    let header = f.get_padding(false).unwrap();
    assert_eq!((header.bytes, header.len), expected.marshal().unwrap());
}
