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

use std::fmt::Write as _;
use std::panic::{AssertUnwindSafe, catch_unwind};

use achilles_sfu::packet::PacketInfo;
use achilles_sfu::rtpmunger::{
    Counters, Error, RtpMunger, RtpMungerSeed, RtpMungerState, SequenceNumberOrdering,
};
use achilles_sfu::utils::rangemap::{RangeMap, RangeMapError, RangeMapState, RangeVal};
use common::{Step, case_files, mismatch, state_after, steps};
use serde_json::{Value, json};

/// Every field that differs, by its path, so a field one side does not have is named.
fn differences(go: &Value, rust: &Value, at: &str, found: &mut Vec<String>) {
    match (go, rust) {
        (Value::Object(go), Value::Object(rust)) => {
            for (key, value) in go {
                let path = format!("{at}.{key}");
                match rust.get(key) {
                    Some(other) => differences(value, other, &path, found),
                    None => found.push(format!("field {path} of the Go dump is missing in Rust")),
                }
            }
            for key in rust.keys().filter(|key| !go.contains_key(*key)) {
                found.push(format!("field {at}.{key} is not in the Go dump"));
            }
        }
        (Value::Array(go), Value::Array(rust)) if go.len() == rust.len() => {
            for (index, (value, other)) in go.iter().zip(rust).enumerate() {
                differences(value, other, &format!("{at}[{index}]"), found);
            }
        }
        _ if go != rust => found.push(format!("{at}: Go {go}, Rust {rust}")),
        _ => {}
    }
}

fn compare(
    case: &Value,
    step: &Step<'_>,
    what: &str,
    go: &Value,
    rust: &Value,
) -> Result<(), String> {
    if go == rust {
        return Ok(());
    }
    let mut found = Vec::new();
    differences(go, rust, "", &mut found);
    Err(format!(
        "{}\n  {}",
        mismatch(case, step, what, go, rust),
        found.join("\n  ")
    ))
}

/// A panic of the port or of the replay is the failure of one case, not the end of the run.
fn guarded<T>(run: impl FnOnce() -> T) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|cause| {
        let text = cause
            .downcast_ref::<&str>()
            .map(|text| (*text).to_owned())
            .or_else(|| cause.downcast_ref::<String>().cloned());
        format!("panic: {}", text.unwrap_or_default())
    })
}

/// One case up to its first difference.
fn replay<T>(
    case: &Value,
    new: &impl Fn(&Value) -> T,
    call: &impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: &impl Fn(&T) -> Value,
) -> Result<(), String> {
    let id = &case["id"];
    let mut object =
        guarded(|| new(&case["init"])).map_err(|e| format!("{id} init {}: {e}", case["init"]))?;
    let steps = steps(case);
    let mut dumps = 0;
    for step in &steps {
        let go = Value::from(step.outputs.to_vec());
        // After `invalid` (Go panicked) the port must not have changed.
        let before = (step.outputs.first() == Some(&json!("invalid"))).then(|| dump(&object));
        let rust = guarded(|| Value::from(call(&mut object, step)))
            .map_err(|e| mismatch(case, step, "replay", &go, &json!(e)))?;
        compare(case, step, "output", &go, &rust)?;
        if let Some(before) = before {
            compare(case, step, "state after invalid", &before, &dump(&object))?;
        }
        if let Some(go) = state_after(case, step.number) {
            dumps += 1;
            compare(case, step, "state", go, &dump(&object))?;
        }
    }
    let recorded = case["state"].as_array().expect("state is an array").len();
    if dumps != recorded {
        return Err(format!("{id}: {dumps} of {recorded} state dumps compared"));
    }
    let last = steps.last().ok_or_else(|| format!("{id}: no steps"))?;
    compare(case, last, "final state", &case["final"], &dump(&object))
}

fn run_part<T>(
    part: &str,
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&T) -> Value,
) {
    let (mut passed, mut total) = (0, 0);
    let mut report = String::new();
    for file in case_files(part) {
        let profile = file.path.file_stem().unwrap().to_string_lossy();
        assert!(
            file.header["part"] == part && file.header["cases"] == file.cases.len(),
            "{}: header {} does not fit the file",
            file.path.display(),
            file.header
        );
        let mut good = 0;
        let mut failures = String::new();
        for case in &file.cases {
            let result = guarded(|| replay(case, &new, &call, &dump))
                .map_err(|e| format!("{}: {e}", case["id"]))
                .and_then(|result| result);
            match result {
                Ok(()) => good += 1,
                Err(text) => writeln!(failures, "{text}").unwrap(),
            }
        }
        writeln!(
            report,
            "parity {part}/{profile}: {good} of {} cases\n{failures}",
            file.cases.len()
        )
        .unwrap();
        passed += good;
        total += file.cases.len();
    }
    println!("{report}parity {part}: {passed} of {total} cases");
    assert!(total > 0, "parity {part}: no cases");
    assert!(passed == total, "parity {part}: {passed} of {total} cases");
}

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
    run_part("rangemap", new_range_map, range_step, |map| {
        range_state(map.debug_state())
    });
}

#[test]
fn rtpmunger() {
    run_part("rtpmunger", new_munger, munger_step, munger_dump);
}
