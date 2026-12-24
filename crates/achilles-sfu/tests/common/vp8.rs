//! The written forms of VP8 payloads and of the VP8 munger.

use achilles_sfu::codec::vp8::Vp8Error;
use achilles_sfu::codecmunger::{CodecMungerError, Vp8DebugState};
use serde_json::{Value, json};

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn unhex(value: &Value) -> Vec<u8> {
    let text = value.as_str().expect("bytes are a hex string");
    assert!(text.len().is_multiple_of(2), "odd hex {text}");
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).expect("hex"))
        .collect()
}

pub fn vp8_error(error: Vp8Error) -> &'static str {
    match error {
        Vp8Error::ShortPacket => "short_packet",
        Vp8Error::NilPacket => "nil_packet",
        Vp8Error::InvalidPacket => "invalid_packet",
    }
}

pub fn munger_error(error: CodecMungerError) -> &'static str {
    match error {
        CodecMungerError::NotVp8 => "not_vp8",
        CodecMungerError::OutOfOrderVp8PictureIdCacheMiss => {
            "out_of_order_vp8_picture_id_cache_miss"
        }
        CodecMungerError::FilteredTemporalLayer => "filtered_temporal_layer",
        CodecMungerError::FilteredOutOfOrder => "filtered_out_of_order",
        CodecMungerError::Descriptor(error) => vp8_error(error),
    }
}

pub fn munger_value(state: Vp8DebugState) -> Value {
    let Vp8DebugState {
        max_picture_id,
        max_m_bit,
        total_wrap,
        last_wrap,
        ext_last_picture_id,
        picture_id_offset,
        picture_id_used,
        last_tl0_pic_idx,
        tl0_pic_idx_offset,
        tl0_pic_idx_used,
        tid_used,
        last_key_idx,
        key_idx_offset,
        key_idx_used,
        missing_picture_ids,
        dropped_picture_ids,
        exempted_picture_ids,
    } = state;
    json!({
        "picture_id_wrap_handler": {
            "max_picture_id": max_picture_id,
            "max_m_bit": max_m_bit,
            "total_wrap": total_wrap,
            "last_wrap": last_wrap,
        },
        "ext_last_picture_id": ext_last_picture_id,
        "picture_id_offset": picture_id_offset,
        "picture_id_used": picture_id_used,
        "last_tl0_pic_idx": last_tl0_pic_idx,
        "tl0_pic_idx_offset": tl0_pic_idx_offset,
        "tl0_pic_idx_used": tl0_pic_idx_used,
        "tid_used": tid_used,
        "last_key_idx": last_key_idx,
        "key_idx_offset": key_idx_offset,
        "key_idx_used": key_idx_used,
        "missing_picture_ids": missing_picture_ids,
        "dropped_picture_ids": dropped_picture_ids,
        "exempted_picture_ids": exempted_picture_ids,
    })
}
