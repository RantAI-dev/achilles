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

use achilles_sfu::codec::vp8::{Vp8Descriptor, is_vp8_key_frame, vpx_picture_id_size_diff};
use achilles_sfu::codecmunger::{CodecHeader, CodecMunger, Null, Vp8, Vp8MungerState};
use achilles_sfu::packet::PacketInfo;
use achilles_sfu::videolayerselector::temporallayerselector::{self, TemporalLayerSelector};
use common::values::{flag, keys, number, uint};
use common::vp8::{hex, munger_error, munger_value, unhex, vp8_error};
use common::{Step, run_part};
use serde_json::{Value, json};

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
    let mut pkt = packet(&[], number(temporal), flag(marker));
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
    let (this, next) =
        temporallayerselector::Vp8::new().select(&pkt, number(current), number(target));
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
                    ext_last_picture_id: number(&seed["ext_last_picture_id"]),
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
                munger.update_and_get(pkt, flag(out_of_order), flag(has_gap), number(max_temporal))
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

#[test]
fn vp8desc() {
    run_part(
        "vp8desc",
        &[
            ("cut", 32),
            ("key_frame", 4),
            ("limits", 10),
            ("marshal", 8),
            ("random", 13),
            ("size_diff", 1),
            ("valid", 13),
        ],
        |init| keys(init, &[]),
        |(), step| descriptor_step(step),
        |()| json!({}),
    );
}

#[test]
fn vp8temporal() {
    run_part(
        "vp8temporal",
        &[("complete", 25), ("layer_sync", 6)],
        |init| keys(init, &[]),
        |(), step| temporal_step(step),
        |()| json!({}),
    );
}

#[test]
fn vp8munger() {
    run_part(
        "vp8munger",
        &[
            ("after_gap", 2),
            ("dropped_limit", 4),
            ("exempted_limit", 4),
            ("fields", 3),
            ("int32_max", 2),
            ("loss", 2),
            ("m_bit", 4),
            ("missing_limit", 5),
            ("no_descriptor", 2),
            ("no_picture_id", 2),
            ("null", 2),
            ("padding", 2),
            ("random", 2),
            ("redetermine", 2),
            ("reorder", 2),
            ("seeded", 3),
            ("steady", 2),
            ("switch", 2),
            ("temporal_drop", 2),
            ("tl0_key_wrap", 2),
            ("wrap_15", 2),
            ("wrap_7", 2),
        ],
        new_munger,
        munger_step,
        |munger| match munger {
            CodecMunger::Null(_) => json!({}),
            CodecMunger::Vp8(vp8) => munger_value(vp8.debug_state()),
        },
    );
}
