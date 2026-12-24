//! Replays the cases recorded from LiveKit's video layer selector (`tests/fixtures/README.md`, part
//! `videolayerselector`) and compares every output, every dump and the final state.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use achilles_sfu::buffer::VideoLayer;
use achilles_sfu::codec::vp8::Vp8Descriptor;
use achilles_sfu::packet::PacketInfo;
use achilles_sfu::videolayerselector::temporallayerselector::{TemporalLayerSelector, Vp8};
use achilles_sfu::videolayerselector::{
    BaseDebugState, BoxedTemporalLayerSelector, Null, Simulcast, VideoLayerSelector,
};
use common::{Step, mismatch, state_after};
use serde_json::{Value, json};

const PART: &str = "videolayerselector";
/// The recorder dumps the state after every 16th step.
const DUMP_EVERY: usize = 16;

/// `temporallayerselector/null.go`. The port leaves it out, but cases set it.
#[derive(Debug)]
struct NullTemporal;

impl TemporalLayerSelector for NullTemporal {
    // null.go:35-37, Select
    fn select(&self, _ext_pkt: &PacketInfo<'_>, _current: i32, target: i32) -> (i32, i32) {
        (target, target)
    }

    fn debug_name(&self) -> &'static str {
        "null"
    }
}

fn keys(value: &Value) -> Vec<&str> {
    let object = value.as_object().expect("an object");
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys
}

fn boolean(value: &Value) -> bool {
    value
        .as_bool()
        .unwrap_or_else(|| panic!("{value} is no boolean"))
}

fn number(value: &Value) -> i32 {
    value
        .as_i64()
        .and_then(|n| i32::try_from(n).ok())
        .unwrap_or_else(|| panic!("{value} is no int32"))
}

fn layer(value: &Value) -> VideoLayer {
    match value.as_array().map(Vec::as_slice) {
        Some([spatial, temporal]) => VideoLayer {
            spatial: number(spatial),
            temporal: number(temporal),
        },
        _ => panic!("{value} is no layer"),
    }
}

fn layer_value(layer: VideoLayer) -> Value {
    json!([layer.spatial, layer.temporal])
}

fn packet(
    is_key_frame: bool,
    temporal: &Value,
    marker: &Value,
    vp8: Option<Vp8Descriptor>,
) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: 0,
        ext_timestamp: 0,
        ssrc: 0,
        payload_type: 0,
        marker: boolean(marker),
        payload: &[],
        spatial: -1,
        temporal: number(temporal),
        is_key_frame,
        vp8,
        is_out_of_order: false,
        arrival: 0,
    }
}

fn descriptor(value: &Value, temporal: &Value) -> Option<Vp8Descriptor> {
    if value.is_null() {
        return None;
    }
    match value.as_array().map(Vec::as_slice) {
        Some([is_key_frame, s, y]) => Some(Vp8Descriptor {
            is_key_frame: boolean(is_key_frame),
            s: boolean(s),
            y: boolean(y),
            tid: u8::try_from(number(temporal)).expect("a temporal layer of a descriptor"),
            ..Vp8Descriptor::default()
        }),
        _ => panic!("{value} is no descriptor"),
    }
}

fn temporal_selector(value: &Value) -> Option<BoxedTemporalLayerSelector> {
    if value.is_null() {
        return None;
    }
    match value.as_str() {
        Some("vp8") => Some(Box::new(Vp8::new())),
        Some("null") => Some(Box::new(NullTemporal)),
        _ => panic!("unknown temporal layer selector {value}"),
    }
}

fn build(init: &Value) -> VideoLayerSelector {
    assert_eq!(keys(init), ["selector"], "init has other keys");
    match init["selector"].as_str() {
        Some("null") => VideoLayerSelector::Null(Null::new()),
        Some("simulcast") => VideoLayerSelector::Simulcast(Simulcast::new()),
        _ => panic!("unknown selector in {init}"),
    }
}

/// Runs one step and returns its outputs in the order of the README.
fn call(s: &mut VideoLayerSelector, step: &Step<'_>) -> Vec<Value> {
    match (step.name, step.inputs) {
        ("from_other", []) => {
            let other = std::mem::replace(s, VideoLayerSelector::Null(Null::new()));
            *s = VideoLayerSelector::Simulcast(Simulcast::from_other(other));
        }
        ("set_temporal_layer_selector", [tls]) => {
            s.set_temporal_layer_selector(temporal_selector(tls));
        }
        ("set_enable_start_at_desired_quality", [enable]) => {
            s.set_enable_start_at_desired_quality(boolean(enable));
        }
        ("set_max", [to]) => s.set_max(layer(to)),
        ("set_target", [to]) => s.set_target(layer(to)),
        ("set_max_seen", [to]) => s.set_max_seen(layer(to)),
        ("set_current", [to]) => s.set_current(layer(to)),
        ("set_max_spatial", [to]) => s.set_max_spatial(number(to)),
        ("set_max_temporal", [to]) => s.set_max_temporal(number(to)),
        ("set_max_seen_spatial", [to]) => s.set_max_seen_spatial(number(to)),
        ("set_max_seen_temporal", [to]) => s.set_max_seen_temporal(number(to)),
        ("set_request_spatial", [to]) => s.set_request_spatial(number(to)),
        ("rollback", []) => s.rollback(),
        ("get_max", []) => return vec![layer_value(s.get_max())],
        ("get_target", []) => return vec![layer_value(s.get_target())],
        ("get_max_seen", []) => return vec![layer_value(s.get_max_seen())],
        ("get_current", []) => return vec![layer_value(s.get_current())],
        ("get_request_spatial", []) => return vec![s.get_request_spatial().into()],
        ("is_overshoot_okay", []) => return vec![s.is_overshoot_okay().into()],
        ("check_sync", []) => {
            let (locked, layer) = s.check_sync();
            return vec![locked.into(), layer.into()];
        }
        ("select", [is_key_frame, temporal, marker, layer]) => {
            let pkt = packet(boolean(is_key_frame), temporal, marker, None);
            let result = s.select(&pkt, number(layer));
            return vec![
                result.is_selected.into(),
                result.is_relevant.into(),
                result.is_switching.into(),
                result.is_resuming.into(),
                result.rtp_marker.into(),
            ];
        }
        ("select_temporal", [temporal, vp8, marker]) => {
            let vp8 = descriptor(vp8, temporal);
            let is_key_frame = vp8.as_ref().is_some_and(|vp8| vp8.is_key_frame);
            let pkt = packet(is_key_frame, temporal, marker, vp8);
            return vec![s.select_temporal(&pkt).into()];
        }
        (name, inputs) => panic!("unknown step {name} with {} inputs", inputs.len()),
    }
    Vec::new()
}

fn dump(s: &VideoLayerSelector) -> Value {
    let selector = match s {
        VideoLayerSelector::Null(_) => "null",
        VideoLayerSelector::Simulcast(_) => "simulcast",
    };
    // without `..`, so a new field does not go uncompared
    let BaseDebugState {
        temporal_layer_selector,
        max_layer,
        max_seen_layer,
        target_layer,
        previous_target_layer,
        request_spatial,
        current_layer,
        previous_layer,
        enable_start_at_desired_quality,
    } = s.debug_state();
    json!({
        "selector": selector,
        "tls": temporal_layer_selector,
        "max_layer": layer_value(max_layer),
        "max_seen_layer": layer_value(max_seen_layer),
        "target_layer": layer_value(target_layer),
        "previous_target_layer": layer_value(previous_target_layer),
        "request_spatial": request_spatial,
        "current_layer": layer_value(current_layer),
        "previous_layer": layer_value(previous_layer),
        "enable_start_at_desired_quality": enable_start_at_desired_quality,
    })
}

/// The first difference of a case, or nothing.
fn replay(case: &Value) -> Result<(), String> {
    assert_eq!(
        keys(case),
        ["final", "id", "init", "state", "steps"],
        "{} has other keys",
        case["id"]
    );
    let steps = common::steps(case);
    // a dump at a step the replay never reaches would go uncompared
    let dumped: Vec<Option<u64>> = case["state"]
        .as_array()
        .expect("state is an array")
        .iter()
        .map(|entry| entry[0].as_u64())
        .collect();
    let expected: Vec<Option<u64>> = (1..=steps.len())
        .filter(|number| number % DUMP_EVERY == 0)
        .map(|number| u64::try_from(number).ok())
        .collect();
    assert_eq!(dumped, expected, "{}: the steps with a dump", case["id"]);

    let mut selector = build(&case["init"]);
    let compare = |step: &Step<'_>, what: &str, go: &Value, rust: &Value| {
        if go == rust {
            Ok(())
        } else {
            Err(mismatch(case, step, what, go, rust))
        }
    };
    for step in &steps {
        let rust = Value::from(call(&mut selector, step));
        compare(step, "output", &Value::from(step.outputs.to_vec()), &rust)?;
        if let Some(go) = state_after(case, step.number) {
            compare(step, "state", go, &dump(&selector))?;
        }
    }
    let last = steps.last().expect("a case has steps");
    compare(last, "final state", &case["final"], &dump(&selector))
}

#[test]
fn the_selector_decides_as_livekit_does() {
    let (mut passed, mut total) = (0, 0);
    let mut failures = Vec::new();
    for file in common::case_files(PART) {
        let profile = file.header["profile"].as_str().expect("a profile");
        assert_eq!(
            file.header["cases"],
            file.cases.len(),
            "{}",
            file.path.display()
        );
        let failed: Vec<String> = file
            .cases
            .iter()
            .filter_map(|case| replay(case).err())
            .collect();
        let right = file.cases.len() - failed.len();
        println!(
            "parity {PART}/{profile}: {right} of {} cases",
            file.cases.len()
        );
        passed += right;
        total += file.cases.len();
        failures.extend(failed);
    }
    println!("parity {PART}: {passed} of {total} cases");
    assert!(total > 0, "no cases");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
