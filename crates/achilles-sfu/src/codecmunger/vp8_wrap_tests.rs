//! Ours, not translated: numbers at their limits, with the expected values worked out from the
//! lines of `pkg/sfu/codecmunger/vp8.go` named at each.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

use super::*;
use crate::codec::vp8::Vp8Error;

/// A descriptor with a picture number and nothing else.
fn picture(picture_id: u16, m: bool) -> Vp8Descriptor {
    Vp8Descriptor {
        first_byte: 0x10,
        i: true,
        m,
        picture_id,
        header_size: if m { 4 } else { 3 },
        ..Vp8Descriptor::default()
    }
}

fn packet(vp8: Vp8Descriptor) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: 0,
        ext_timestamp: 0,
        ssrc: 0,
        payload_type: 0,
        marker: false,
        payload: &[],
        spatial: -1,
        temporal: i32::from(vp8.tid),
        is_key_frame: vp8.is_key_frame,
        vp8: Some(vp8),
        is_out_of_order: false,
        arrival: 0,
    }
}

fn started(first: Vp8Descriptor) -> Vp8 {
    let mut v = Vp8::new();
    v.set_last(&packet(first));
    v
}

/// In order, no gap, every layer wanted.
fn send(v: &mut Vp8, vp8: Vp8Descriptor) -> Vec<u8> {
    let (_, header) = v.update_and_get(&packet(vp8), false, false, 3).unwrap();
    header.as_slice().to_vec()
}

fn filtered(v: &mut Vp8, picture_id: u16) -> Result<(usize, CodecHeader), CodecMungerError> {
    let mut vp8 = picture(picture_id, false);
    vp8.tid = 1;
    v.update_and_get(&packet(vp8), false, false, 0)
}

fn gap(v: &mut Vp8, vp8: Vp8Descriptor, max_temporal_layer: i32) {
    v.update_and_get(&packet(vp8), false, true, max_temporal_layer)
        .unwrap();
}

fn late(v: &mut Vp8, vp8: Vp8Descriptor) -> Result<(usize, CodecHeader), CodecMungerError> {
    v.update_and_get(&packet(vp8), true, false, 3)
}

#[test]
fn seven_bit_numbers_go_on_in_fifteen_bits_after_127() {
    // vp8.go:483 wrap at 128, vp8.go:297 M follows the outgoing number
    let mut v = started(picture(126, false));
    assert_eq!(send(&mut v, picture(127, false)), [0x90, 0x80, 127]);
    let (n_in, header) = v
        .update_and_get(&packet(picture(0, false)), false, false, 3)
        .unwrap();
    assert_eq!((n_in, header.as_slice()), (3, &[0x90, 0x80, 0x80, 128][..]));
}

#[test]
fn fifteen_bit_numbers_wrap_after_32767_to_the_short_form() {
    // vp8.go:479-480
    let mut v = started(picture(32766, true));
    assert_eq!(send(&mut v, picture(32767, true)), [0x90, 0x80, 0xff, 0xff]);
    assert_eq!(send(&mut v, picture(0, true)), [0x90, 0x80, 0]);
    assert_eq!(v.debug_state().ext_last_picture_id, 32768);
}

#[test]
fn the_mode_bit_changes_from_fifteen_to_seven_bits_at_the_wrap() {
    // vp8.go:443-449 the old maximum is cut with the old mode
    let mut v = started(picture(32766, true));
    send(&mut v, picture(32767, true));
    assert_eq!(send(&mut v, picture(0, false)), [0x90, 0x80, 0]);
    assert_eq!(send(&mut v, picture(1, false)), [0x90, 0x80, 1]);
    let state = v.debug_state();
    assert_eq!(
        (state.max_picture_id, state.total_wrap, state.max_m_bit),
        (32769, 32768, false)
    );
}

#[test]
fn the_mode_bit_changes_from_seven_to_fifteen_bits_without_a_wrap() {
    // vp8.go:451-455, vp8.go:482-485
    let mut v = started(picture(126, false));
    send(&mut v, picture(127, false));
    assert_eq!(send(&mut v, picture(128, true)), [0x90, 0x80, 0x80, 128]);
    assert_eq!(v.debug_state().total_wrap, 0);
}

#[test]
fn an_old_picture_after_the_wrap_is_unwrapped_backwards() {
    // vp8.go:462-465
    let mut v = started(picture(126, false));
    send(&mut v, picture(126, false));
    gap(&mut v, picture(1, false), 3);
    let (_, header) = late(&mut v, picture(127, false)).unwrap();
    assert_eq!(header.as_slice(), [0x90, 0x80, 127]);
    let (_, header) = late(&mut v, picture(0, false)).unwrap();
    assert_eq!(header.as_slice(), [0x90, 0x80, 0x80, 128]);
}

#[test]
fn an_extended_number_past_int32_wraps_and_walks_nothing() {
    // vp8.go:488 totalWrap wraps, vp8.go:222-225 the walk from a larger to a smaller number
    let mut v = Vp8::new();
    v.picture_id_wrap_handler = Vp8PictureIdWrapHandler {
        max_picture_id: i32::MAX - 100,
        max_m_bit: true,
        total_wrap: i32::MAX - 100,
        last_wrap: 0,
    };
    let (_, header) = v
        .update_and_get(&packet(picture(200, true)), false, true, 3)
        .unwrap();
    assert_eq!(header.as_slice(), [0x90, 0x80, 99]);
    let state = v.debug_state();
    assert_eq!(state.max_picture_id, i32::MIN + 32867);
    assert_eq!(state.total_wrap, i32::MIN + 32667);
    assert!(state.missing_picture_ids.is_empty());
}

fn layered(picture_id: u16, tl0_pic_idx: u8, key_idx: u8) -> Vp8Descriptor {
    Vp8Descriptor {
        first_byte: 0x10,
        i: true,
        picture_id,
        l: true,
        tl0_pic_idx,
        t: true,
        k: true,
        key_idx,
        header_size: 5,
        ..Vp8Descriptor::default()
    }
}

#[test]
fn layer_and_key_indexes_wrap_at_a_switch() {
    let mut v = started(layered(10, 3, 2));
    v.update_offsets(&packet(layered(50, 0, 0)));
    let state = v.debug_state();
    // vp8.go:143 `0 - 3 - 1` as uint8, vp8.go:147 `(0 - 2 - 1) & 0x1f`
    assert_eq!((state.tl0_pic_idx_offset, state.key_idx_offset), (252, 29));
    // vp8.go:287-288
    assert_eq!(send(&mut v, layered(50, 0, 0)), [0x90, 0xf0, 11, 4, 3]);
}

#[test]
fn layer_and_key_indexes_wrap_in_padding() {
    let mut v = started(layered(10, 255, 31));
    gap(&mut v, layered(10, 255, 31), 3);
    // vp8.go:342 and 354
    let header = v.update_and_get_padding(true).unwrap();
    assert_eq!(header.as_slice(), [0x90, 0xf0, 11, 0, 0x20]);
    let state = v.debug_state();
    assert_eq!((state.last_tl0_pic_idx, state.last_key_idx), (0, 0));
    // vp8.go:356, the key offset is not cut to 5 bits
    assert_eq!((state.tl0_pic_idx_offset, state.key_idx_offset), (255, 255));
    // vp8.go:185-190, `31 - 255` as uint8 is 32, which five bits show as 0
    let (_, header) = late(&mut v, layered(10, 255, 31)).unwrap();
    assert_eq!(header.as_slice(), [0x90, 0xf0, 10, 0, 0]);
}

#[test]
fn padding_of_a_stream_without_optional_fields_is_one_byte() {
    // vp8.go:322-325, vp8.go:359-373
    let mut v = Vp8::new();
    assert_eq!(v.update_and_get_padding(true).unwrap().as_slice(), [0x10]);
    assert_eq!(v.debug_state().picture_id_offset, 0);
}

#[test]
fn padding_moves_a_long_picture_number_over_32767() {
    // vp8.go:329-338
    let mut v = started(picture(32767, true));
    assert_eq!(
        v.update_and_get_padding(false).unwrap().as_slice(),
        [0x90, 0x80, 0xff, 0xff]
    );
    assert_eq!(
        v.update_and_get_padding(true).unwrap().as_slice(),
        [0x90, 0x80, 0]
    );
    let state = v.debug_state();
    assert_eq!(
        (state.ext_last_picture_id, state.picture_id_offset),
        (32768, -1)
    );
}

#[test]
fn the_missing_cache_holds_50_pictures_and_drops_the_oldest() {
    // vp8.go:222-224 and 240-243
    let mut v = started(picture(100, false));
    send(&mut v, picture(100, false));
    gap(&mut v, picture(149, true), 3);
    let missing = v.debug_state().missing_picture_ids;
    assert_eq!((missing.len(), missing[0].0, missing[49].0), (50, 100, 149));

    gap(&mut v, picture(150, true), 3);
    let missing = v.debug_state().missing_picture_ids;
    assert_eq!((missing.len(), missing[0].0, missing[49].0), (50, 101, 150));
    assert_eq!(
        late(&mut v, picture(100, true)),
        Err(CodecMungerError::OutOfOrderVp8PictureIdCacheMiss)
    );
    assert!(late(&mut v, picture(101, true)).is_ok());
}

#[test]
fn a_gap_of_51_pictures_records_only_the_newest_50() {
    // vp8.go:222-224
    let mut v = started(picture(100, false));
    send(&mut v, picture(100, false));
    gap(&mut v, picture(150, true), 3);
    let missing = v.debug_state().missing_picture_ids;
    assert_eq!((missing.len(), missing[0].0, missing[49].0), (50, 101, 150));
}

#[test]
fn the_dropped_cache_holds_20_pictures_and_drops_the_oldest() {
    // vp8.go:263-272
    let mut v = started(picture(0, false));
    for picture_id in 1..=20 {
        assert_eq!(
            filtered(&mut v, picture_id),
            Err(CodecMungerError::FilteredTemporalLayer)
        );
    }
    let state = v.debug_state();
    assert_eq!(
        (
            state.dropped_picture_ids.len(),
            state.dropped_picture_ids[0]
        ),
        (20, (1, true))
    );

    let _ = filtered(&mut v, 21);
    let state = v.debug_state();
    assert_eq!(
        (
            state.dropped_picture_ids.len(),
            state.dropped_picture_ids[0]
        ),
        (20, (2, true))
    );
    assert_eq!(state.picture_id_offset, 21);
}

#[test]
fn a_dropped_picture_stays_out_of_the_missing_cache() {
    // vp8.go:233-236
    let mut v = started(picture(10, false));
    send(&mut v, picture(10, false));
    let _ = filtered(&mut v, 11);
    gap(&mut v, picture(12, false), 3);
    assert_eq!(v.debug_state().missing_picture_ids, [(12, 1)]);
}

#[test]
fn the_exempted_cache_holds_20_pictures_and_drops_the_oldest() {
    // vp8.go:249-255
    let mut v = started(picture(100, false));
    let above = |picture_id| {
        let mut vp8 = picture(picture_id, false);
        vp8.tid = 1;
        vp8
    };
    for picture_id in 101..=120 {
        gap(&mut v, above(picture_id), 0);
    }
    let state = v.debug_state();
    assert_eq!(
        (
            state.exempted_picture_ids.len(),
            state.exempted_picture_ids[0]
        ),
        (20, (101, true))
    );

    gap(&mut v, above(121), 0);
    let state = v.debug_state();
    assert_eq!(
        (
            state.exempted_picture_ids.len(),
            state.exempted_picture_ids[0]
        ),
        (20, (102, true))
    );
    // vp8.go:260-274, only a picture that is still exempted goes through
    assert!(filtered(&mut v, 102).is_ok());
    assert_eq!(
        filtered(&mut v, 101),
        Err(CodecMungerError::FilteredTemporalLayer)
    );
}

#[test]
fn a_switch_empties_the_three_caches() {
    // vp8.go:150-153
    let mut v = started(picture(10, false));
    let _ = filtered(&mut v, 11);
    let mut above = picture(13, false);
    above.tid = 1;
    gap(&mut v, above, 0);
    v.update_offsets(&packet(picture(90, false)));
    let state = v.debug_state();
    assert!(state.missing_picture_ids.is_empty());
    assert!(state.dropped_picture_ids.is_empty());
    assert!(state.exempted_picture_ids.is_empty());
}

#[test]
fn a_packet_without_a_descriptor_changes_nothing() {
    // vp8.go:107-110, 132-135, 158-161
    let mut v = started(picture(10, false));
    let before = v.debug_state();
    let mut bare = packet(picture(90, false));
    bare.vp8 = None;
    v.set_last(&bare);
    v.update_offsets(&bare);
    assert_eq!(
        v.update_and_get(&bare, false, true, 3),
        Err(CodecMungerError::NotVp8)
    );
    assert_eq!(v.debug_state(), before);
}

#[test]
fn three_seven_bit_wraps_in_a_row_keep_counting() {
    // vp8.go:462-492
    let mut v = started(picture(126, false));
    let steps: [(u16, &[u8]); 8] = [
        (126, &[0x90, 0x80, 126]),
        (127, &[0x90, 0x80, 127]),
        (0, &[0x90, 0x80, 0x80, 128]),
        (60, &[0x90, 0x80, 0x80, 188]),
        (120, &[0x90, 0x80, 0x80, 248]),
        (0, &[0x90, 0x80, 0x81, 0x00]),
        (60, &[0x90, 0x80, 0x81, 0x3c]),
        (120, &[0x90, 0x80, 0x81, 0x78]),
    ];
    for (picture_id, expected) in steps {
        assert_eq!(send(&mut v, picture(picture_id, false)), expected);
    }
    // the third wrap, with a gap so the pictures before it are recorded
    let (_, header) = v
        .update_and_get(&packet(picture(0, false)), false, true, 3)
        .unwrap();
    assert_eq!(header.as_slice(), [0x90, 0x80, 0x81, 0x80]);
    assert_eq!(v.debug_state().total_wrap, 384);
    // 127 from before that wrap is 383
    let (_, header) = late(&mut v, picture(127, false)).unwrap();
    assert_eq!(header.as_slice(), [0x90, 0x80, 0x81, 0x7f]);
}

#[test]
fn three_fifteen_bit_wraps_in_a_row_keep_counting() {
    // vp8.go:478-492
    let mut v = started(picture(30_000, true));
    send(&mut v, picture(30_000, true));
    for _ in 0..3 {
        assert_eq!(send(&mut v, picture(8_000, true)), [0x90, 0x80, 0x9f, 0x40]);
        assert_eq!(
            send(&mut v, picture(20_000, true)),
            [0x90, 0x80, 0xce, 0x20]
        );
        assert_eq!(
            send(&mut v, picture(32_000, true)),
            [0x90, 0x80, 0xfd, 0x00]
        );
    }
    let state = v.debug_state();
    assert_eq!(
        (state.total_wrap, state.ext_last_picture_id),
        (3 * 32_768, 3 * 32_768 + 32_000)
    );
}

#[test]
fn a_step_of_exactly_half_the_range_is_not_a_wrap() {
    // vp8.go:385-391
    let mut handler = Vp8PictureIdWrapHandler::default();
    handler.init(100, false);
    assert_eq!(handler.unwrap(36, false), 36);
    handler.init(100, false);
    assert_eq!(handler.unwrap(35, false), 128 + 35);
    handler.init(20_000, true);
    assert_eq!(handler.unwrap(3_616, true), 3_616);
    handler.init(20_000, true);
    assert_eq!(handler.unwrap(3_615, true), 32_768 + 3_615);
}

#[test]
fn a_number_half_a_wrap_ahead_is_still_new() {
    // vp8.go:462-465, old only past the maximum plus half the last wrap
    let mut handler = Vp8PictureIdWrapHandler {
        max_picture_id: 130,
        max_m_bit: false,
        total_wrap: 128,
        last_wrap: 128,
    };
    assert_eq!(handler.unwrap(66, false), 128 + 66);
    assert_eq!(handler.unwrap(67, false), 67);
}

#[test]
fn a_short_form_from_an_empty_long_header_is_written() {
    // vp8.go:307 gives -1 in Go for this hand-built size, and vp8.go:172 is its only reader
    let mut v = started(picture(4, true));
    let mut vp8 = picture(5, true);
    vp8.header_size = 0;
    let (n_in, header) = v.update_and_get(&packet(vp8), false, false, 3).unwrap();
    assert_eq!((n_in, header.as_slice()), (0, &[0x90, 0x80, 5][..]));
}

#[test]
fn a_descriptor_longer_than_the_buffer_is_an_error_on_both_paths() {
    // vp8.go:195-197 and 310-312, after the state has moved
    let mut v = started(picture(10, false));
    let mut long = picture(11, false);
    long.header_size = 9;
    assert_eq!(
        v.update_and_get(&packet(long.clone()), false, true, 3),
        Err(CodecMungerError::Descriptor(Vp8Error::ShortPacket))
    );
    assert_eq!(v.debug_state().ext_last_picture_id, 11);
    assert_eq!(
        late(&mut v, long),
        Err(CodecMungerError::Descriptor(Vp8Error::ShortPacket))
    );
}

#[test]
fn a_filtered_packet_without_a_picture_number_moves_no_offset() {
    // vp8.go:263
    let mut v = started(picture(10, false));
    let mut bare = picture(11, false);
    bare.i = false;
    bare.tid = 1;
    assert_eq!(
        v.update_and_get(&packet(bare), false, false, 0),
        Err(CodecMungerError::FilteredTemporalLayer)
    );
    let state = v.debug_state();
    assert_eq!(state.picture_id_offset, 0);
    assert!(state.dropped_picture_ids.is_empty());
}

#[test]
fn a_switch_of_a_stream_without_picture_numbers_leaves_them_alone() {
    // vp8.go:137-140
    let layer = |tl0_pic_idx| Vp8Descriptor {
        first_byte: 0x10,
        l: true,
        tl0_pic_idx,
        t: true,
        header_size: 4,
        ..Vp8Descriptor::default()
    };
    let mut v = started(layer(7));
    v.update_offsets(&packet(layer(20)));
    let state = v.debug_state();
    assert_eq!(
        (
            state.max_picture_id,
            state.picture_id_offset,
            state.tl0_pic_idx_offset
        ),
        (0, 0, 12)
    );
    assert_eq!(send(&mut v, layer(20)), [0x90, 0x60, 8, 0]);
}
