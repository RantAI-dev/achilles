//! The range map and the RTP munger against the cases recorded from LiveKit's Go code. The format
//! is in `fixtures/README.md`. Every case is replayed, and each part fails once at its end with the
//! first differing step of every failing case.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use achilles_sfu::packet::PacketInfo;
use achilles_sfu::rtpmunger::{
    Counters, Error, RtpMunger, RtpMungerSeed, RtpMungerState, SequenceNumberOrdering,
};
use achilles_sfu::utils::rangemap::{RangeMap, RangeMapError, RangeMapState, RangeVal};
use common::{Step, run_part};
use serde_json::{Value, json};

fn flag(value: &Value) -> bool {
    value.as_bool().expect("a boolean")
}

/// Unsigned values are read as `u64` or narrower, never through a float or a signed type.
fn uint<T: TryFrom<u64>>(value: &Value) -> T {
    value
        .as_u64()
        .and_then(|n| T::try_from(n).ok())
        .unwrap_or_else(|| panic!("an unsigned number that fits: {value}"))
}

fn range_error(error: RangeMapError) -> &'static str {
    match error {
        RangeMapError::ReversedOrder => "reversed_order",
        RangeMapError::KeyNotFound => "key_not_found",
        RangeMapError::KeyTooOld => "key_too_old",
        RangeMapError::KeyExcluded => "key_excluded",
    }
}

fn new_range_map(init: &Value) -> RangeMap<u64> {
    let object = init.as_object().expect("init is an object");
    assert!(
        object.len() == 1 && object.contains_key("size"),
        "unknown init {init}"
    );
    RangeMap::new(uint(&init["size"]))
}

fn range_step(map: &mut RangeMap<u64>, step: &Step<'_>) -> Vec<Value> {
    match (step.name, step.inputs) {
        ("clear", [start, value]) => {
            map.clear_and_reset_value(uint(start), uint(value));
            vec![]
        }
        ("dec", [end, dec]) => {
            map.dec_value(uint(end), uint(dec));
            vec![]
        }
        ("exclude", [start, end]) => match map.exclude_range(uint(start), uint(end)) {
            Ok(()) => vec![Value::Null],
            Err(error) => vec![json!(range_error(error))],
        },
        ("get", [key]) => match map.get_value(uint(key)) {
            Ok(value) => vec![Value::Null, json!(value)],
            Err(error) => vec![json!(range_error(error))],
        },
        (name, inputs) => panic!("unknown step {name} with {} inputs", inputs.len()),
    }
}

fn range_state(state: RangeMapState<u64>) -> Value {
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

fn packet(ext_sequence_number: u64, ext_timestamp: u64, payload: &[u8]) -> PacketInfo<'_> {
    PacketInfo {
        ext_sequence_number,
        ext_timestamp,
        ssrc: 0,
        payload_type: 0,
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

fn ordering(ordering: SequenceNumberOrdering) -> &'static str {
    match ordering {
        SequenceNumberOrdering::Contiguous => "contiguous",
        SequenceNumberOrdering::OutOfOrder => "out_of_order",
        SequenceNumberOrdering::Gap => "gap",
        SequenceNumberOrdering::Duplicate => "duplicate",
    }
}

fn munger_error(error: Error) -> &'static str {
    match error {
        Error::OutOfOrderSequenceNumberCacheMiss => "out_of_order_sequence_number_cache_miss",
        Error::PaddingOnlyPacket => "padding_only_packet",
        Error::DuplicatePacket => "duplicate_packet",
        Error::PaddingNotOnFrameBoundary => "padding_not_on_frame_boundary",
        Error::Invalid => "invalid",
    }
}

fn new_munger(init: &Value) -> RtpMunger {
    assert!(
        init.as_object().is_some_and(serde_json::Map::is_empty),
        "unknown init {init}"
    );
    RtpMunger::new()
}

fn munger_step(munger: &mut RtpMunger, step: &Step<'_>) -> Vec<Value> {
    match (step.name, step.inputs) {
        ("set_last", [sn, ts]) => {
            munger.set_last_sn_ts(&packet(uint(sn), uint(ts), &[]));
            vec![]
        }
        ("offsets", [sn, ts, sn_adjust, ts_adjust]) => {
            munger.update_sn_ts_offsets(
                &packet(uint(sn), uint(ts), &[]),
                uint(sn_adjust),
                uint(ts_adjust),
            );
            vec![]
        }
        ("dropped", [sn]) => {
            munger.packet_dropped(&packet(uint(sn), 0, &[]));
            vec![]
        }
        ("get", [sn, ts, length, is_key_frame, marker]) => {
            let payload = vec![0; uint(length)];
            let mut pkt = packet(uint(sn), uint(ts), &payload);
            pkt.is_key_frame = flag(is_key_frame);
            pkt.marker = flag(marker);
            match munger.update_and_get_sn_ts(&pkt, flag(marker)) {
                Ok(params) => vec![
                    Value::Null,
                    json!(ordering(params.sn_ordering)),
                    json!(params.ext_sequence_number),
                    json!(params.ext_timestamp),
                ],
                Err(error) => {
                    let mut out = vec![json!(munger_error(error))];
                    out.extend(error.sn_ordering().map(|o| json!(ordering(o))));
                    out
                }
            }
        }
        ("pad", [num, clock_rate, frame_rate, force_marker, ext_rtp_timestamp]) => {
            match munger.update_and_get_padding_sn_ts(
                uint(num),
                uint(clock_rate),
                uint(frame_rate),
                flag(force_marker),
                uint(ext_rtp_timestamp),
            ) {
                Ok(values) => {
                    let pairs: Vec<Value> = values
                        .iter()
                        .map(|v| json!([v.ext_sequence_number, v.ext_timestamp]))
                        .collect();
                    vec![Value::Null, Value::from(pairs)]
                }
                Err(error) => vec![json!(munger_error(error))],
            }
        }
        ("boundary", []) => vec![json!(munger.is_on_frame_boundary())],
        ("seed_state", [sn, second_sn, ts, second_ts, marker, second_marker]) => {
            munger.seed_state(&RtpMungerSeed {
                ext_last_sequence_number: uint(sn),
                ext_second_last_sequence_number: uint(second_sn),
                ext_last_timestamp: uint(ts),
                ext_second_last_timestamp: uint(second_ts),
                last_marker: flag(marker),
                second_last_marker: flag(second_marker),
            });
            vec![]
        }
        (name, inputs) => panic!("unknown step {name} with {} inputs", inputs.len()),
    }
}

fn munger_dump(munger: &RtpMunger) -> Value {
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
    } = munger.debug_state();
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

#[test]
fn rangemap() {
    run_part(
        "rangemap",
        &[
            ("errors", 1),
            ("limit", 1),
            ("random", 4),
            ("start", 14),
            ("steady", 2),
        ],
        new_range_map,
        range_step,
        |map| range_state(map.debug_state()),
    );
}

#[test]
fn rtpmunger() {
    run_part(
        "rtpmunger",
        &[
            ("copy_after_drop", 1),
            ("dropped", 2),
            ("dropped_after_gap", 1),
            ("duplicate", 1),
            ("key_frame_gate", 2),
            ("loss", 1),
            ("padding_limits", 2),
            ("padding_only", 1),
            ("padding_runs", 2),
            ("paused", 1),
            ("random", 2),
            ("range_limit", 1),
            ("reorder", 2),
            ("seeded", 3),
            ("start", 13),
            ("steady", 1),
            ("switch", 2),
            ("switch_ts_wrap", 2),
            ("wrap_dropped", 2),
            ("wrap_gap", 2),
            ("wrap_reorder", 2),
            ("wrap_switch", 2),
        ],
        new_munger,
        munger_step,
        |munger| munger_dump(munger),
    );
}
