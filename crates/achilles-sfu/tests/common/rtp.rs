//! The written forms of the RTP munger and its range map.

use achilles_sfu::rtpmunger::{Counters, Error, RtpMungerState, SequenceNumberOrdering};
use achilles_sfu::utils::rangemap::{RangeMapState, RangeVal};
use serde_json::{Value, json};

pub fn range_state(state: RangeMapState<u64>) -> Value {
    let RangeMapState {
        half_range,
        size,
        ranges,
    } = state;
    let ranges: Vec<Value> = ranges
        .into_iter()
        .map(|RangeVal { start, end, value }| json!([start, end, value]))
        .collect();
    json!({ "half_range": half_range, "size": size, "ranges": ranges })
}

pub fn ordering(ordering: SequenceNumberOrdering) -> &'static str {
    match ordering {
        SequenceNumberOrdering::Contiguous => "contiguous",
        SequenceNumberOrdering::OutOfOrder => "out_of_order",
        SequenceNumberOrdering::Gap => "gap",
        SequenceNumberOrdering::Duplicate => "duplicate",
    }
}

pub fn munger_error(error: Error) -> &'static str {
    match error {
        Error::OutOfOrderSequenceNumberCacheMiss => "out_of_order_sequence_number_cache_miss",
        Error::PaddingOnlyPacket => "padding_only_packet",
        Error::DuplicatePacket => "duplicate_packet",
        Error::PaddingNotOnFrameBoundary => "padding_not_on_frame_boundary",
        Error::Invalid => "invalid",
    }
}

pub fn munger_value(state: RtpMungerState) -> Value {
    let RtpMungerState {
        ext_highest_incoming_sn,
        sn_range_map,
        ext_last_sn,
        ext_second_last_sn,
        sn_offset,
        ext_last_ts,
        ext_second_last_ts,
        ts_offset,
        last_marker,
        second_last_marker,
        ext_rtx_gate_sn,
        is_in_rtx_gate_region,
        counters,
    } = state;
    let Counters {
        last_sn_mismatch,
        cannot_roll_back,
        exclude_range,
        unexpected_ordering,
        sn_offset: sn_offset_errors,
    } = counters;
    json!({
        "ext_highest_incoming_sn": ext_highest_incoming_sn,
        "sn_range_map": range_state(sn_range_map),
        "ext_last_sn": ext_last_sn,
        "ext_second_last_sn": ext_second_last_sn,
        "sn_offset": sn_offset,
        "ext_last_ts": ext_last_ts,
        "ext_second_last_ts": ext_second_last_ts,
        "ts_offset": ts_offset,
        "last_marker": last_marker,
        "second_last_marker": second_last_marker,
        "ext_rtx_gate_sn": ext_rtx_gate_sn,
        "is_in_rtx_gate_region": is_in_rtx_gate_region,
        "counters": {
            "last_sn_mismatch": last_sn_mismatch,
            "cannot_roll_back": cannot_roll_back,
            "exclude_range": exclude_range,
            "unexpected_ordering": unexpected_ordering,
            "sn_offset": sn_offset_errors,
        },
    })
}
