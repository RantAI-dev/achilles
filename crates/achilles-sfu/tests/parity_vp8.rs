//! The VP8 descriptor, temporal selector and munger against the cases recorded from LiveKit's Go
//! code. The format is in `fixtures/README.md`. Every case is replayed, and each part fails once at
//! its end with the first differing step of every failing case.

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
use std::path::PathBuf;

use achilles_sfu::codec::vp8::{
    Vp8Descriptor, Vp8Error, is_vp8_key_frame, vpx_picture_id_size_diff,
};
use achilles_sfu::codecmunger::{
    CodecHeader, CodecMunger, CodecMungerError, Null, Vp8, Vp8DebugState, Vp8MungerState,
};
use achilles_sfu::packet::PacketInfo;
use achilles_sfu::videolayerselector::temporallayerselector::{self, TemporalLayerSelector};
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

fn cases_root() -> PathBuf {
    std::env::var_os(common::CASES_ENV).map_or_else(common::fixtures_dir, PathBuf::from)
}

fn run_part<T>(
    part: &str,
    new: impl Fn(&Value) -> T,
    call: impl Fn(&mut T, &Step<'_>) -> Vec<Value>,
    dump: impl Fn(&T) -> Value,
) {
    let root = cases_root();
    assert!(root.is_dir(), "no case folder {}", root.display());
    if !root.join(part).exists() {
        println!(
            "parity {part}: skipped, no folder {}",
            root.join(part).display()
        );
        return;
    }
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

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(value: &Value) -> Vec<u8> {
    let text = value.as_str().expect("bytes are a hex string");
    assert!(text.len().is_multiple_of(2), "odd hex {text}");
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).expect("hex"))
        .collect()
}

fn flag(value: &Value) -> bool {
    value.as_bool().expect("a boolean")
}

fn int<T: TryFrom<i64>>(value: &Value) -> T {
    value
        .as_i64()
        .and_then(|n| T::try_from(n).ok())
        .unwrap_or_else(|| panic!("a number that fits: {value}"))
}

fn uint<T: TryFrom<u64>>(value: &Value) -> T {
    value
        .as_u64()
        .and_then(|n| T::try_from(n).ok())
        .unwrap_or_else(|| panic!("an unsigned number that fits: {value}"))
}

/// An `init` with exactly these keys.
fn keys(init: &Value, expected: &[&str]) {
    let object = init.as_object().expect("init is an object");
    assert!(
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key)),
        "unknown init {init}"
    );
}

fn vp8_error(error: Vp8Error) -> &'static str {
    match error {
        Vp8Error::ShortPacket => "short_packet",
        Vp8Error::NilPacket => "nil_packet",
        Vp8Error::InvalidPacket => "invalid_packet",
    }
}

fn munger_error(error: CodecMungerError) -> &'static str {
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

/// The 14 values in the order of the Go struct.
fn fields(vp8: &Vp8Descriptor) -> Value {
    let Vp8Descriptor {
        first_byte,
        s,
        i,
        m,
        picture_id,
        l,
        tl0_pic_idx,
        t,
        tid,
        y,
        k,
        key_idx,
        header_size,
        is_key_frame,
    } = *vp8;
    json!([
        first_byte,
        s,
        i,
        m,
        picture_id,
        l,
        tl0_pic_idx,
        t,
        tid,
        y,
        k,
        key_idx,
        header_size,
        is_key_frame,
    ])
}

fn from_fields(value: &Value) -> Vp8Descriptor {
    let f = value.as_array().expect("a descriptor");
    assert_eq!(f.len(), 14, "a descriptor of 14 values");
    Vp8Descriptor {
        first_byte: uint(&f[0]),
        s: flag(&f[1]),
        i: flag(&f[2]),
        m: flag(&f[3]),
        picture_id: uint(&f[4]),
        l: flag(&f[5]),
        tl0_pic_idx: uint(&f[6]),
        t: flag(&f[7]),
        tid: uint(&f[8]),
        y: flag(&f[9]),
        k: flag(&f[10]),
        key_idx: uint(&f[11]),
        header_size: uint(&f[12]),
        is_key_frame: flag(&f[13]),
    }
}

fn descriptor_step(step: &Step<'_>) -> Vec<Value> {
    match (step.name, step.inputs) {
        // A `null` payload is Go's nil slice, which a Rust slice cannot be: it fails in `unhex`.
        ("unmarshal", [payload]) => match Vp8Descriptor::parse(&unhex(payload)) {
            Ok(vp8) => vec![Value::Null, fields(&vp8)],
            Err(error) => vec![json!(vp8_error(error))],
        },
        ("marshal_to", [descriptor]) => {
            let mut buf = [0; 8];
            match from_fields(descriptor).marshal_to(&mut buf) {
                Ok(n) => vec![Value::Null, json!(hex(&buf[..n]))],
                Err(error) => vec![json!(vp8_error(error))],
            }
        }
        ("picture_id_size_diff", [first, second]) => {
            vec![json!(vpx_picture_id_size_diff(flag(first), flag(second)))]
        }
        ("is_key_frame", [payload]) => vec![json!(is_vp8_key_frame(&unhex(payload)))],
        (name, inputs) => panic!("unknown step {name} with {} inputs", inputs.len()),
    }
}

fn packet(payload: &[u8], temporal: i32, marker: bool) -> PacketInfo<'_> {
    PacketInfo {
        ext_sequence_number: 0,
        ext_timestamp: 0,
        ssrc: 0,
        payload_type: 0,
        marker,
        payload,
        spatial: -1,
        temporal,
        is_key_frame: false,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

fn temporal_step(step: &Step<'_>) -> Vec<Value> {
    assert_eq!(step.name, "select", "unknown step");
    let [current, target, temporal, bits, marker] = step.inputs else {
        panic!("select takes five inputs")
    };
    let mut pkt = packet(&[], int(temporal), flag(marker));
    if !bits.is_null() {
        let Some([is_key_frame, s, y]) = bits.as_array().map(Vec::as_slice) else {
            panic!("three values of the descriptor: {bits}")
        };
        pkt.is_key_frame = flag(is_key_frame);
        pkt.vp8 = Some(Vp8Descriptor {
            is_key_frame: flag(is_key_frame),
            s: flag(s),
            y: flag(y),
            tid: uint(temporal),
            ..Vp8Descriptor::default()
        });
    }
    let (this, next) = temporallayerselector::Vp8::new().select(&pkt, int(current), int(target));
    vec![json!(this), json!(next)]
}

fn new_munger(init: &Value) -> CodecMunger {
    let mut null = Null::new();
    match init["munger"].as_str() {
        Some("null") => {
            keys(init, &["munger"]);
            CodecMunger::Null(null)
        }
        Some("vp8") => {
            keys(init, &["munger", "seed"]);
            let seed = &init["seed"];
            if !seed.is_null() {
                keys(
                    seed,
                    &[
                        "ext_last_picture_id",
                        "picture_id_used",
                        "last_tl0_pic_idx",
                        "tl0_pic_idx_used",
                        "tid_used",
                        "last_key_idx",
                        "key_idx_used",
                    ],
                );
                null.seed_state(Some(&Vp8MungerState {
                    ext_last_picture_id: int(&seed["ext_last_picture_id"]),
                    picture_id_used: flag(&seed["picture_id_used"]),
                    last_tl0_pic_idx: uint(&seed["last_tl0_pic_idx"]),
                    tl0_pic_idx_used: flag(&seed["tl0_pic_idx_used"]),
                    tid_used: flag(&seed["tid_used"]),
                    last_key_idx: uint(&seed["last_key_idx"]),
                    key_idx_used: flag(&seed["key_idx_used"]),
                }));
            }
            CodecMunger::Vp8(Vp8::from_other(&CodecMunger::Null(null)))
        }
        _ => panic!("unknown init {init}"),
    }
}

/// The packet of a payload, as the receive buffer hands it over.
fn received(payload: &[u8]) -> PacketInfo<'_> {
    packet(payload, 0, false)
        .with_vp8()
        .expect("a recorded packet parses")
}

/// Runs `call` with the packet of a step; `null` is a packet without a descriptor.
fn with_packet<T>(payload: &Value, call: impl FnOnce(&PacketInfo<'_>) -> T) -> T {
    if payload.is_null() {
        return call(&packet(&[], 0, false));
    }
    let bytes = unhex(payload);
    call(&received(&bytes))
}

fn header_hex(header: &CodecHeader) -> Value {
    json!(hex(header.as_slice()))
}

fn munger_step(munger: &mut CodecMunger, step: &Step<'_>) -> Vec<Value> {
    match (step.name, step.inputs) {
        ("set_last", [payload]) => {
            with_packet(payload, |pkt| munger.set_last(pkt));
            vec![]
        }
        ("offsets", [payload]) => {
            with_packet(payload, |pkt| munger.update_offsets(pkt));
            vec![]
        }
        ("get", [payload, out_of_order, has_gap, max_temporal]) => {
            let result = with_packet(payload, |pkt| {
                munger.update_and_get(pkt, flag(out_of_order), flag(has_gap), int(max_temporal))
            });
            match result {
                Ok((size, header)) => vec![Value::Null, json!(size), header_hex(&header)],
                Err(error) => vec![json!(munger_error(error))],
            }
        }
        ("pad", [new_picture]) => match munger.update_and_get_padding(flag(new_picture)) {
            // The null munger has no bytes, Go's nil slice.
            Ok(header) if header.len == 0 && matches!(munger, CodecMunger::Null(_)) => {
                vec![Value::Null, Value::Null]
            }
            Ok(header) => vec![Value::Null, header_hex(&header)],
            Err(error) => vec![json!(munger_error(error))],
        },
        ("from_other", []) => {
            *munger = CodecMunger::Vp8(Vp8::from_other(munger));
            vec![]
        }
        ("cycle", [count, payloads]) => {
            let bytes: Vec<Vec<u8>> = payloads
                .as_array()
                .expect("a list of packets")
                .iter()
                .map(unhex)
                .collect();
            let packets: Vec<PacketInfo<'_>> = bytes.iter().map(|b| received(b)).collect();
            for _ in 0..uint::<u64>(count) {
                for pkt in &packets {
                    // The recorder drops the results too.
                    let _ = munger.update_and_get(pkt, false, false, 3);
                }
            }
            vec![]
        }
        (name, inputs) => panic!("unknown step {name} with {} inputs", inputs.len()),
    }
}

fn munger_dump(munger: &CodecMunger) -> Value {
    let CodecMunger::Vp8(vp8) = munger else {
        return json!({});
    };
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
    } = vp8.debug_state();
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

#[test]
fn vp8desc() {
    run_part(
        "vp8desc",
        |init| keys(init, &[]),
        |(), step| descriptor_step(step),
        |()| json!({}),
    );
}

#[test]
fn vp8temporal() {
    run_part(
        "vp8temporal",
        |init| keys(init, &[]),
        |(), step| temporal_step(step),
        |()| json!({}),
    );
}

#[test]
fn vp8munger() {
    run_part("vp8munger", new_munger, munger_step, munger_dump);
}
