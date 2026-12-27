// Copyright 2023 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Rust port of pkg/sfu/codecmunger/vp8_test.go at LiveKit v1.14.1 (8a74bad9). Changed: translated
// to Rust, with the part of testutils these tests use; differences none.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

use super::*;

static ZEROS: [u8; 64] = [0; 64];

/// The parts of `testutils.TestExtPacketParams` these tests set.
#[derive(Clone, Copy, Default)]
struct TestExtPacketParams {
    sequence_number: u16,
    timestamp: u32,
    ssrc: u32,
    payload_size: usize,
}

// testutils/data.go GetTestExtPacketVP8
fn get_test_ext_packet_vp8(
    params: &TestExtPacketParams,
    vp8: &Vp8Descriptor,
) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: u64::from(params.sequence_number),
        ext_timestamp: u64::from(params.timestamp),
        ssrc: params.ssrc,
        payload_type: 0,
        marker: false,
        payload: &ZEROS[..params.payload_size],
        spatial: 0,
        temporal: i32::from(vp8.tid),
        is_key_frame: vp8.is_key_frame,
        vp8: Some(vp8.clone()),
        is_out_of_order: false,
        arrival: 0,
    }
}

/// The descriptor most of these tests start from.
fn base_vp8(tid: u8) -> Vp8Descriptor {
    Vp8Descriptor {
        first_byte: 25,
        s: false,
        i: true,
        m: true,
        picture_id: 13467,
        l: true,
        tl0_pic_idx: 233,
        t: true,
        tid,
        y: true,
        k: true,
        key_idx: 23,
        header_size: 6,
        is_key_frame: true,
    }
}

fn base_params() -> TestExtPacketParams {
    TestExtPacketParams {
        sequence_number: 23333,
        timestamp: 0x00ab_cdef,
        ssrc: 0x1234_5678,
        payload_size: 0,
    }
}

fn marshalled(vp8: &Vp8Descriptor) -> Vec<u8> {
    let (buf, n) = vp8.marshal().unwrap();
    buf[..n].to_vec()
}

fn compare(expected: &Vp8, actual: &Vp8) -> bool {
    expected.picture_id_wrap_handler == actual.picture_id_wrap_handler
        && expected.ext_last_picture_id == actual.ext_last_picture_id
        && expected.picture_id_offset == actual.picture_id_offset
        && expected.picture_id_used == actual.picture_id_used
        && expected.last_tl0_pic_idx == actual.last_tl0_pic_idx
        && expected.tl0_pic_idx_offset == actual.tl0_pic_idx_offset
        && expected.tl0_pic_idx_used == actual.tl0_pic_idx_used
        && expected.tid_used == actual.tid_used
        && expected.last_key_idx == actual.last_key_idx
        && expected.key_idx_offset == actual.key_idx_offset
        && expected.key_idx_used == actual.key_idx_used
}

#[test]
fn test_set_last() {
    let mut v = Vp8::new();

    let params = base_params();
    let vp8 = base_vp8(13);
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    let expected_vp8 = Vp8 {
        picture_id_wrap_handler: Vp8PictureIdWrapHandler {
            max_picture_id: 13466,
            max_m_bit: true,
            total_wrap: 0,
            last_wrap: 0,
        },
        ext_last_picture_id: 13467,
        picture_id_offset: 0,
        picture_id_used: true,
        last_tl0_pic_idx: 233,
        tl0_pic_idx_offset: 0,
        tl0_pic_idx_used: true,
        tid_used: true,
        last_key_idx: 23,
        key_idx_offset: 0,
        key_idx_used: true,
        ..Vp8::new()
    };

    v.set_last(&ext_pkt);
    assert!(compare(&expected_vp8, &v));
}

#[test]
fn test_update_offsets() {
    let mut v = Vp8::new();

    let params = base_params();
    let vp8 = base_vp8(13);
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);
    v.set_last(&ext_pkt);

    let params = TestExtPacketParams {
        sequence_number: 56789,
        ssrc: 0x8765_4321,
        ..params
    };
    let vp8 = Vp8Descriptor {
        picture_id: 345,
        tl0_pic_idx: 12,
        key_idx: 4,
        ..vp8
    };
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);
    v.update_offsets(&ext_pkt);

    let expected_vp8 = Vp8 {
        picture_id_wrap_handler: Vp8PictureIdWrapHandler {
            max_picture_id: 344,
            max_m_bit: true,
            total_wrap: 0,
            last_wrap: 0,
        },
        ext_last_picture_id: 13467,
        picture_id_offset: 345 - 13467 - 1,
        picture_id_used: true,
        last_tl0_pic_idx: 233,
        // (12 - 233 - 1) & 0xff
        tl0_pic_idx_offset: 34,
        tl0_pic_idx_used: true,
        tid_used: true,
        last_key_idx: 23,
        // (4 - 23 - 1) & 0x1f
        key_idx_offset: 12,
        key_idx_used: true,
        ..Vp8::new()
    };
    assert!(compare(&expected_vp8, &v));
}

#[test]
fn test_out_of_order_picture_id() {
    let mut v = Vp8::new();

    let params = base_params();
    let mut vp8 = base_vp8(1);
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);
    v.set_last(&ext_pkt);
    let _ = v.update_and_get(&ext_pkt, false, false, 2);

    // out-of-order sequence number not in the missing picture id cache
    vp8.picture_id = 13466;
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    assert_eq!(
        v.update_and_get(&ext_pkt, true, false, 2),
        Err(CodecMungerError::OutOfOrderVp8PictureIdCacheMiss)
    );

    // create a hole in picture id
    vp8.picture_id = 13469;
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    let mut expected_vp8 = base_vp8(1);
    expected_vp8.picture_id = 13469;
    let (n_in, hdr) = v.update_and_get(&ext_pkt, false, true, 2).unwrap();
    assert_eq!(n_in, 6);
    assert_eq!(hdr.as_slice(), marshalled(&expected_vp8));

    // all three, the last, the current and the in-between should have been added to missing picture id cache
    assert_eq!(v.picture_id_offset(13467), Some(0));
    assert_eq!(v.picture_id_offset(13468), Some(0));
    assert_eq!(v.picture_id_offset(13469), Some(0));

    // out-of-order sequence number should be in the missing picture id cache
    vp8.picture_id = 13468;
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    expected_vp8.picture_id = 13468;
    let (n_in, hdr) = v.update_and_get(&ext_pkt, true, false, 2).unwrap();
    assert_eq!(n_in, 6);
    assert_eq!(hdr.as_slice(), marshalled(&expected_vp8));
}

#[test]
fn test_temporal_layer_filtering() {
    let mut v = Vp8::new();

    let mut params = base_params();
    let vp8 = base_vp8(1);
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);
    v.set_last(&ext_pkt);

    // translate
    assert_eq!(
        v.update_and_get(&ext_pkt, false, false, 0),
        Err(CodecMungerError::FilteredTemporalLayer)
    );
    assert_eq!(v.dropped_picture_ids.get(13467), Some(true));
    assert_eq!(v.picture_id_offset, 1);

    // another packet with the same picture id.
    // It should be dropped, but offset should not be updated.
    params.sequence_number = 23334;
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    assert_eq!(
        v.update_and_get(&ext_pkt, false, false, 0),
        Err(CodecMungerError::FilteredTemporalLayer)
    );
    assert_eq!(v.dropped_picture_ids.get(13467), Some(true));
    assert_eq!(v.picture_id_offset, 1);

    // another packet with the same picture id, but a gap in sequence number.
    // It should be dropped, but offset should not be updated.
    params.sequence_number = 23337;
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    assert_eq!(
        v.update_and_get(&ext_pkt, false, false, 0),
        Err(CodecMungerError::FilteredTemporalLayer)
    );
    assert_eq!(v.dropped_picture_ids.get(13467), Some(true));
    assert_eq!(v.picture_id_offset, 1);
}

#[test]
fn test_gap_in_sequence_number_same_picture() {
    let mut v = Vp8::new();

    let params = TestExtPacketParams {
        sequence_number: 65533,
        payload_size: 33,
        ..base_params()
    };
    let vp8 = base_vp8(1);
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);
    v.set_last(&ext_pkt);

    let expected_vp8 = base_vp8(1);
    let (n_in, hdr) = v.update_and_get(&ext_pkt, false, false, 2).unwrap();
    assert_eq!(n_in, 6);
    assert_eq!(hdr.as_slice(), marshalled(&expected_vp8));

    // telling there is a gap in sequence number will add pictures to missing picture cache
    let (n_in, hdr) = v.update_and_get(&ext_pkt, false, true, 2).unwrap();
    assert_eq!(n_in, 6);
    assert_eq!(hdr.as_slice(), marshalled(&expected_vp8));

    assert_eq!(v.picture_id_offset(13467), Some(0));
}

#[test]
fn test_update_and_get_padding() {
    let mut v = Vp8::new();

    let params = TestExtPacketParams {
        payload_size: 20,
        ..base_params()
    };
    let vp8 = base_vp8(13);
    let ext_pkt = get_test_ext_packet_vp8(&params, &vp8);

    v.set_last(&ext_pkt);

    // getting padding with repeat of last picture
    let buf = v.update_and_get_padding(false).unwrap();
    let mut expected_vp8 = Vp8Descriptor {
        first_byte: 16,
        tid: 0,
        ..base_vp8(0)
    };
    assert_eq!(buf.as_slice(), marshalled(&expected_vp8));

    // getting padding with new picture
    let buf = v.update_and_get_padding(true).unwrap();
    expected_vp8.picture_id = 13468;
    expected_vp8.tl0_pic_idx = 234;
    expected_vp8.key_idx = 24;
    assert_eq!(buf.as_slice(), marshalled(&expected_vp8));
}

#[test]
fn test_vp8_picture_id_wrap_handler() {
    let mut v = Vp8PictureIdWrapHandler::default();

    v.init(109, false);
    assert_eq!(v.max_picture_id(), 109);
    assert!(!v.max_m_bit);

    v.update_max_picture_id(109_350, true);
    assert_eq!(v.max_picture_id(), 109_350);
    assert!(v.max_m_bit);

    // start with something close to the 15-bit wrap around point
    v.init(32766, true);

    // out-of-order, do not wrap
    assert_eq!(v.unwrap(32750, true), 32750);
    assert_eq!(v.total_wrap, 0);
    assert_eq!(v.last_wrap, 0);

    // wrap at 15-bits
    assert_eq!(v.unwrap(5, false), 32773); // 15-bit wrap at 32768 + 5 = 32773
    assert_eq!(v.total_wrap, 32768);
    assert_eq!(v.last_wrap, 32768);

    // set things near 7-bit wrap point
    v.update_max_picture_id(32893, false); // 32768 + 125

    // wrap at 7-bits
    assert_eq!(v.unwrap(5, true), 32901); // 15-bit wrap at 32768 + 7-bit wrap at 128 + 5 =  32901
    assert_eq!(v.total_wrap, 32896); // one 15-bit wrap + one 7-bit wrap
    assert_eq!(v.last_wrap, 128);

    // a new picture in 7-bit mode much with a gap in between.
    // A big enough gap which would have been treated as out-of-order in 7-bit mode.
    v.update_max_picture_id(32901, false);
    assert_eq!(v.unwrap(73, false), 32841); // 15-bit wrap at 32768 + 73 =  32841

    // a new picture in 15-bit mode much with a gap in between.
    // A big enough gap which would have been treated as out-of-order in 7-bit mode.
    v.update_max_picture_id(32901, true);
    v.last_wrap = 32768;
    assert_eq!(v.unwrap(73, false), 32969); // 15-bit wrap at 32768 + 7-bit wrap at 128 + 73 =  32969
}

#[test]
fn test_vp8_missing_pictures_bounded_at_int32_limit() {
    let mut v = Vp8::new();
    v.picture_id_wrap_handler = Vp8PictureIdWrapHandler {
        max_picture_id: i32::MAX - 100,
        max_m_bit: true,
        total_wrap: i32::MAX - 32767,
        last_wrap: 0,
    };
    let vp8 = Vp8Descriptor {
        i: true,
        m: true,
        picture_id: 32767,
        header_size: 4,
        ..Vp8Descriptor::default()
    };
    let ep = get_test_ext_packet_vp8(&TestExtPacketParams::default(), &vp8);
    v.update_and_get(&ep, false, true, 3).unwrap();
    assert_eq!(v.missing_picture_ids.len(), MISSING_PICTURE_IDS_THRESHOLD);
    assert_eq!(v.missing_picture_ids.back(), Some(i32::MAX));
    assert_eq!(v.missing_picture_ids.front(), Some(i32::MAX - 50 + 1));
}
