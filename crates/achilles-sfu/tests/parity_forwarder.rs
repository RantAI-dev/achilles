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

use achilles_sfu::codecmunger;
use achilles_sfu::forwarder::{
    CodecMungerDebugState, Forwarder, ForwarderConfig, ForwarderDebugState, Kind, Mime, RefInfo,
    VideoAllocationProvisional, VideoLayerMode,
};
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::rtpmunger::{RtpMunger, RtpMungerState};
use achilles_sfu::videolayerselector::BaseDebugState;
use common::forwarder::{allocation_value, call, layer_value};
use common::values::{flag, int};
use common::{Step, go_float, run_part};
use serde_json::{Value, json};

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
    fn at_start(
        kind: Kind,
        mime: Option<Mime>,
        clock_rate: u32,
        disable_opportunistic_allocation: bool,
    ) -> Self {
        Self {
            mime,
            clock_rate,
            kind,
            skip_reference_ts: false,
            disable_opportunistic_allocation,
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
    // Only a case that has it on names it. LiveKit's down track never turns it on.
    let disable_opportunistic_allocation = init
        .get("disable_opportunistic_allocation")
        .is_some_and(flag);
    let mut names = vec!["codec", "enable_start_at_desired_quality", "kind", "now"];
    if disable_opportunistic_allocation {
        names.insert(1, "disable_opportunistic_allocation");
    }
    assert_eq!(keys(init), names, "init has other keys");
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
            disable_opportunistic_allocation,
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
            disable_opportunistic_allocation,
        ),
    }
}

/// One step, and what has to hold after it besides the recorded values.
fn step(replay: &mut Replay, step: &Step<'_>) -> Vec<Value> {
    // every field, the private ones too, for a call that must change nothing
    let before = format!("{:?}", replay.forwarder);
    let outputs = match (step.name, step.inputs) {
        ("advance_to", [to]) => {
            replay.now = int(to);
            vec![]
        }
        (name, inputs) => call(&mut replay.forwarder, name, inputs, replay.now),
    };
    if outputs == [json!("invalid")] {
        let after = format!("{:?}", replay.forwarder);
        assert_eq!(
            before, after,
            "{} is invalid but changed the state",
            step.name
        );
    }
    let (_, undumped) = dump(&replay.forwarder);
    assert_eq!(undumped, replay.at_start, "a field no dump has moved");
    outputs
}

#[test]
fn the_forwarder_allocates_as_livekit_does() {
    run_part(
        "forwarderalloc",
        &[
            ("available_gaps", 1),
            ("capacity", 1),
            ("grace", 3),
            ("holes", 1),
            ("invalid", 1),
            ("max_between", 1),
            ("mute", 2),
            ("next_higher", 1),
            ("no_codec", 1),
            ("not_opportunistic", 1),
            ("optimal", 2),
            ("optimal_current", 1),
            ("opus", 1),
            ("overshoot", 1),
            ("pause", 2),
            ("random", 1),
            ("setters", 1),
            ("single_layer", 1),
            ("transitions", 2),
            ("wished_gone", 2),
        ],
        build,
        step,
        |replay| dump(&replay.forwarder).0,
    );
}
