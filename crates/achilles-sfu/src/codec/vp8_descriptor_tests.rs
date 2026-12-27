#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

use super::*;

fn full() -> Vp8Descriptor {
    Vp8Descriptor {
        first_byte: 0x90,
        s: true,
        i: true,
        m: true,
        picture_id: 0x1234,
        l: true,
        tl0_pic_idx: 200,
        t: true,
        tid: 2,
        y: true,
        k: true,
        key_idx: 17,
        header_size: 6,
        is_key_frame: true,
    }
}

#[test]
fn a_full_descriptor_reads_back() {
    let payload = [0x90, 0xf0, 0x92, 0x34, 200, 0xb1, 0x00];
    assert_eq!(Vp8Descriptor::parse(&payload), Ok(full()));
    let (buf, n) = full().marshal().unwrap();
    assert_eq!(&buf[..n], &payload[..6]);
}

#[test]
fn a_short_picture_id_takes_one_byte() {
    let payload = [0x80, 0x80, 0x7f, 0x01];
    let vp8 = Vp8Descriptor::parse(&payload).unwrap();
    assert_eq!((vp8.m, vp8.picture_id, vp8.header_size), (false, 127, 3));
    let (buf, n) = vp8.marshal().unwrap();
    assert_eq!(&buf[..n], &payload[..3]);
}

#[test]
fn a_cut_descriptor_is_an_error_at_every_byte() {
    let payload = [0x90, 0xf0, 0x92, 0x34, 200, 0xb1, 0x00];
    for len in 0..payload.len() {
        assert_eq!(
            Vp8Descriptor::parse(&payload[..len]),
            Err(Vp8Error::ShortPacket),
            "length {len}"
        );
    }
}

#[test]
fn a_layer_index_without_a_temporal_id_is_invalid() {
    // vp8.go:100-102
    assert_eq!(
        Vp8Descriptor::parse(&[0x80, 0x40, 1, 0]),
        Err(Vp8Error::InvalidPacket)
    );
}

#[test]
fn a_descriptor_without_extension_has_one_byte() {
    let vp8 = Vp8Descriptor::parse(&[0x10, 0x00]).unwrap();
    assert_eq!((vp8.header_size, vp8.s, vp8.is_key_frame), (1, true, true));
    let (buf, n) = vp8.marshal().unwrap();
    assert_eq!(&buf[..n], &[0x10]);
}

#[test]
fn an_extension_with_no_field_is_written_without_the_extension_bit() {
    // vp8.go:221-224
    let vp8 = Vp8Descriptor::parse(&[0x90, 0x00, 0x00]).unwrap();
    assert_eq!((vp8.first_byte, vp8.header_size), (0x90, 2));
    let (buf, n) = vp8.marshal().unwrap();
    assert_eq!(&buf[..n], &[0x10]);
}

#[test]
fn the_key_index_alone_leaves_the_temporal_fields_empty() {
    let vp8 = Vp8Descriptor::parse(&[0x80, 0x10, 0xff, 0x01]).unwrap();
    assert_eq!((vp8.t, vp8.tid, vp8.y, vp8.key_idx), (false, 0, false, 31));
    let (buf, n) = vp8.marshal().unwrap();
    assert_eq!(&buf[..n], &[0x80, 0x10, 0x1f]);
}

#[test]
fn a_temporal_id_past_two_bits_is_cut_when_written() {
    // vp8.go:205, `v.TID << 6` on a byte
    let vp8 = Vp8Descriptor {
        t: true,
        tid: 13,
        header_size: 3,
        ..Vp8Descriptor::default()
    };
    let (buf, n) = vp8.marshal().unwrap();
    assert_eq!(&buf[..n], &[0x80, 0x20, 0x40]);
}

#[test]
fn a_long_picture_id_written_short_keeps_the_low_byte() {
    // vp8.go:191, `byte(v.PictureID)`
    let vp8 = Vp8Descriptor {
        i: true,
        picture_id: 0x01ab,
        header_size: 3,
        ..Vp8Descriptor::default()
    };
    let (buf, n) = vp8.marshal().unwrap();
    assert_eq!(&buf[..n], &[0x80, 0x80, 0xab]);
}

#[test]
fn a_header_size_past_the_buffer_is_an_error() {
    // vp8.go:171
    let mut vp8 = full();
    vp8.header_size = MARSHAL_BUFFER_SIZE + 1;
    assert_eq!(vp8.marshal(), Err(Vp8Error::ShortPacket));
    vp8.header_size = MARSHAL_BUFFER_SIZE;
    assert!(vp8.marshal().is_ok());
}

#[test]
fn the_size_difference_follows_the_two_mode_bits() {
    assert_eq!(vpx_picture_id_size_diff(true, true), 0);
    assert_eq!(vpx_picture_id_size_diff(false, false), 0);
    assert_eq!(vpx_picture_id_size_diff(true, false), 1);
    assert_eq!(vpx_picture_id_size_diff(false, true), -1);
}

#[test]
fn a_key_frame_needs_the_start_bit_and_a_clear_p_bit() {
    assert!(is_vp8_key_frame(&[0x10, 0x00]));
    assert!(!is_vp8_key_frame(&[0x10, 0x01]));
    assert!(!is_vp8_key_frame(&[0x00, 0x00]));
    assert!(!is_vp8_key_frame(&[0x10]));
    assert!(!is_vp8_key_frame(&[]));
}

fn packet(payload: &[u8]) -> crate::packet::PacketInfo<'_> {
    crate::packet::PacketInfo {
        ext_sequence_number: 1,
        ext_timestamp: 2,
        ssrc: 3,
        payload_type: 96,
        marker: false,
        payload,
        spatial: -1,
        temporal: 0,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

#[test]
fn a_padding_only_packet_is_kept_without_a_descriptor() {
    // buffer_base.go:1324-1339
    let filled = packet(&[]).with_vp8().unwrap();
    assert_eq!(
        (filled.vp8, filled.temporal, filled.is_key_frame),
        (None, -1, false)
    );
}

#[test]
fn the_packet_constructor_fills_the_vp8_fields() {
    let filled = packet(&[0x90, 0x20, 0x80, 0x00]).with_vp8().unwrap();
    assert_eq!(
        (filled.temporal, filled.is_key_frame, filled.spatial),
        (2, true, -1)
    );
    assert_eq!(filled.vp8.map(|vp8| vp8.header_size), Some(3));
    assert_eq!(packet(&[0x80]).with_vp8(), Err(Vp8Error::ShortPacket));
}
