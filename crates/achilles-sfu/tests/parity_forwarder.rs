//! Replays the cases recorded from LiveKit's forwarder (`tests/fixtures/README.md`, part
//! `forwarderalloc`) and compares every output, every dump and the final state.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use std::panic::{AssertUnwindSafe, catch_unwind};

use achilles_sfu::codecmunger;
use achilles_sfu::forwarder::{
    CodecMungerDebugState, Forwarder, ForwarderConfig, ForwarderDebugState, Kind, Mime, RefInfo,
    VideoAllocationProvisional, VideoLayerMode,
};
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::rtpmunger::{RtpMunger, RtpMungerState};
use achilles_sfu::videolayerselector::BaseDebugState;
use common::forwarder::{allocation_value, call, layer_value};
use common::replay::{DUMP_EVERY, compare};
use common::values::{flag, int, list};
use common::{go_float, state_after};
use serde_json::{Value, json};

const PART: &str = "forwarderalloc";

fn keys(value: &Value) -> Vec<&str> {
    let object = value.as_object().expect("an object");
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys
}

fn provisional_value(provisional: VideoAllocationProvisional) -> Value {
    let VideoAllocationProvisional {
        muted,
        pub_muted,
        max_seen_layer,
        available_layers,
        bitrates,
        max_layer,
        current_layer,
        allocated_layer,
    } = provisional;
    json!({
        "muted": muted,
        "pub_muted": pub_muted,
        "max_seen_layer": layer_value(max_seen_layer),
        "available_layers": available_layers,
        "bitrates": bitrates,
        "max_layer": layer_value(max_layer),
        "current_layer": layer_value(current_layer),
        "allocated_layer": layer_value(allocated_layer),
    })
}

/// Which selector is set. The debug state has no field for it, only the `Debug` form names it.
fn selector_name(forwarder: &Forwarder) -> &'static str {
    let text = format!("{forwarder:?}");
    match (
        text.contains("vls: Simulcast("),
        text.contains("vls: Null("),
    ) {
        (true, false) => "simulcast",
        (false, true) => "null",
        _ => panic!("no selector in {text}"),
    }
}

/// The fields of the debug state that no dump has: they belong to the packets, which no case
/// forwards, or are set when the object is built.
#[derive(Debug, PartialEq)]
struct Undumped {
    mime: Option<Mime>,
    clock_rate: u32,
    kind: Kind,
    skip_reference_ts: bool,
    disable_opportunistic_allocation: bool,
    last_ssrc: u32,
    last_reference_payload_type: i8,
    last_switch_ext_incoming_ts: u64,
    reference_layer_spatial: i32,
    dummy_start_ts_offset: u64,
    ref_infos: [RefInfo; 3],
    ref_video_layer_mode: VideoLayerMode,
    /// `vls.tls`: the dumps of this part have no such key.
    temporal_layer_selector: Option<&'static str>,
    started: bool,
    pre_start_time: Option<MonoNanos>,
    start_pending: bool,
    ext_first_ts: u64,
    packet_temporal: i32,
    rtp_munger: RtpMungerState,
    codec_munger: CodecMungerDebugState,
}

impl Undumped {
    // forwarder.go:303-319, NewForwarder, and DetermineCodec for the mime, the clock rate and the
    // temporal layer selector
    fn at_start(kind: Kind, mime: Option<Mime>, clock_rate: u32) -> Self {
        Self {
            mime,
            clock_rate,
            kind,
            skip_reference_ts: false,
            disable_opportunistic_allocation: false,
            last_ssrc: 0,
            last_reference_payload_type: -1,
            last_switch_ext_incoming_ts: 0,
            reference_layer_spatial: -1,
            dummy_start_ts_offset: 0,
            ref_infos: [RefInfo::default(); 3],
            ref_video_layer_mode: VideoLayerMode::Unused,
            temporal_layer_selector: (mime == Some(Mime::Vp8)).then_some("vp8"),
            started: false,
            pre_start_time: None,
            start_pending: false,
            ext_first_ts: 0,
            packet_temporal: 0,
            rtp_munger: RtpMunger::new().debug_state(),
            codec_munger: if mime == Some(Mime::Vp8) {
                CodecMungerDebugState::Vp8(codecmunger::Vp8::new().debug_state())
            } else {
                CodecMungerDebugState::Null(codecmunger::Null::new().debug_state())
            },
        }
    }
}

/// The dump with the keys of the case files, and the fields it does not have.
fn dump(forwarder: &Forwarder) -> (Value, Undumped) {
    let ForwarderDebugState {
        mime,
        clock_rate,
        kind,
        skip_reference_ts,
        disable_opportunistic_allocation,
        enable_start_at_desired_quality,
        muted,
        pub_muted,
        resume_behind_threshold,
        acquire_deadline,
        last_ssrc,
        last_reference_payload_type,
        last_switch_ext_incoming_ts,
        reference_layer_spatial,
        dummy_start_ts_offset,
        ref_infos,
        ref_video_layer_mode,
        provisional,
        last_allocation,
        vls,
        started,
        pre_start_time,
        start_pending,
        ext_first_ts,
        packet_temporal,
        rtp_munger,
        codec_munger,
    } = forwarder.debug_state();
    let BaseDebugState {
        temporal_layer_selector,
        max_layer,
        max_seen_layer,
        target_layer,
        previous_target_layer,
        request_spatial,
        current_layer,
        previous_layer,
        enable_start_at_desired_quality: vls_enable_start_at_desired_quality,
    } = vls;
    let dumped = json!({
        "muted": muted,
        "pub_muted": pub_muted,
        "resume_behind_threshold": go_float(resume_behind_threshold),
        "acquire_deadline": (acquire_deadline != 0).then_some(acquire_deadline),
        "enable_start_at_desired_quality": enable_start_at_desired_quality,
        "provisional": provisional.map(provisional_value),
        "last_allocation": allocation_value(last_allocation),
        "vls": {
            "selector": selector_name(forwarder),
            "max_layer": layer_value(max_layer),
            "max_seen_layer": layer_value(max_seen_layer),
            "target_layer": layer_value(target_layer),
            "previous_target_layer": layer_value(previous_target_layer),
            "request_spatial": request_spatial,
            "current_layer": layer_value(current_layer),
            "previous_layer": layer_value(previous_layer),
            "enable_start_at_desired_quality": vls_enable_start_at_desired_quality,
        },
    });
    let undumped = Undumped {
        mime,
        clock_rate,
        kind,
        skip_reference_ts,
        disable_opportunistic_allocation,
        last_ssrc,
        last_reference_payload_type,
        last_switch_ext_incoming_ts,
        reference_layer_spatial,
        dummy_start_ts_offset,
        ref_infos,
        ref_video_layer_mode,
        temporal_layer_selector,
        started,
        pre_start_time,
        start_pending,
        ext_first_ts,
        packet_temporal,
        rtp_munger,
        codec_munger,
    };
    (dumped, undumped)
}

struct Replay {
    forwarder: Forwarder,
    now: MonoNanos,
    at_start: Undumped,
}

fn build(init: &Value) -> Replay {
    assert_eq!(
        keys(init),
        ["codec", "enable_start_at_desired_quality", "kind", "now"],
        "init has other keys"
    );
    let kind = match init["kind"].as_str() {
        Some("video") => Kind::Video,
        Some("audio") => Kind::Audio,
        _ => panic!("unknown kind in {init}"),
    };
    // no case records the clock rate, and nothing that is replayed reads it
    let codec = match init["codec"].as_str() {
        Some("vp8") => Some((Mime::Vp8, 90_000)),
        Some("opus") => Some((Mime::Opus, 48_000)),
        None if init["codec"].is_null() => None,
        _ => panic!("unknown codec in {init}"),
    };
    let mut forwarder = Forwarder::new(
        kind,
        ForwarderConfig {
            enable_start_at_desired_quality: flag(&init["enable_start_at_desired_quality"]),
            ..ForwarderConfig::default()
        },
    );
    if let Some((mime, clock_rate)) = codec {
        forwarder.determine_codec(mime, clock_rate, VideoLayerMode::Unused);
    }
    Replay {
        forwarder,
        now: int(&init["now"]),
        at_start: Undumped::at_start(
            kind,
            codec.map(|(mime, _)| mime),
            codec.map_or(0, |(_, clock_rate)| clock_rate),
        ),
    }
}

/// The first difference of a case, or nothing. `at` is left at the step that was running.
fn replay_steps(case: &Value, at: &mut usize) -> Result<(), String> {
    let id = &case["id"];
    assert_eq!(
        keys(case),
        ["final", "id", "init", "state", "steps"],
        "{id} has other keys"
    );
    let steps = common::steps(case);
    // a dump at a step the replay never reaches would go uncompared
    let dumped: Vec<Option<u64>> = list(&case["state"])
        .iter()
        .map(|entry| entry[0].as_u64())
        .collect();
    let expected: Vec<Option<u64>> = (1..=steps.len())
        .filter(|number| number % DUMP_EVERY == 0)
        .map(|number| u64::try_from(number).ok())
        .collect();
    assert_eq!(dumped, expected, "{id}: the steps with a dump");

    let mut replay = build(&case["init"]);
    for step in &steps {
        *at = step.number;
        // every field, the private ones too, for a call that must change nothing
        let before = format!("{:?}", replay.forwarder);
        let rust = Value::from(match (step.name, step.inputs) {
            ("advance_to", [to]) => {
                replay.now = int(to);
                vec![]
            }
            (name, inputs) => call(&mut replay.forwarder, name, inputs, replay.now),
        });
        compare(
            case,
            step,
            "output",
            &Value::from(step.outputs.to_vec()),
            &rust,
        )?;
        if rust == json!(["invalid"]) {
            let after = format!("{:?}", replay.forwarder);
            if before != after {
                return Err(format!(
                    "{id} step {}: {} is invalid but changed the state\n  before: {before}\n  after:  {after}",
                    step.number, step.name
                ));
            }
        }
        let (state, undumped) = dump(&replay.forwarder);
        if undumped != replay.at_start {
            return Err(format!(
                "{id} step {}: a field no dump has moved\n  expected: {:?}\n  Rust:     {undumped:?}",
                step.number, replay.at_start
            ));
        }
        if let Some(go) = state_after(case, step.number) {
            compare(case, step, "state", go, &state)?;
        }
    }
    let last = steps.last().expect("a case has steps");
    compare(
        case,
        last,
        "final state",
        &case["final"],
        &dump(&replay.forwarder).0,
    )
}

/// A panic of the port or of the replay is the failure of one case, not the end of the run.
fn replay_case(case: &Value) -> Result<(), String> {
    let mut at = 0;
    catch_unwind(AssertUnwindSafe(|| replay_steps(case, &mut at))).unwrap_or_else(|cause| {
        let text = cause
            .downcast_ref::<&str>()
            .map(|text| (*text).to_owned())
            .or_else(|| cause.downcast_ref::<String>().cloned());
        Err(format!(
            "{} step {at}: panic: {}",
            case["id"],
            text.unwrap_or_default()
        ))
    })
}

#[test]
fn the_forwarder_allocates_as_livekit_does() {
    let (mut passed, mut total) = (0, 0);
    let mut failures = Vec::new();
    // fails by itself when the part has no case file
    for file in common::case_files(PART) {
        let path = file.path.display();
        let profile = file.header["profile"].as_str().expect("a profile");
        assert_eq!(file.header["part"], PART, "{path}");
        assert_eq!(file.header["cases"], file.cases.len(), "{path}");
        let failed: Vec<String> = file
            .cases
            .iter()
            .filter_map(|case| replay_case(case).err())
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
