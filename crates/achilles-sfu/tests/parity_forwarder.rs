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

use achilles_sfu::bitrates::Bitrates;
use achilles_sfu::buffer::VideoLayer;
use achilles_sfu::forwarder::{
    ForwardError, Forwarder, ForwarderConfig, ForwarderDebugState, Kind, Mime, RefInfo,
    VideoAllocation, VideoAllocationProvisional, VideoLayerMode, VideoPauseReason, VideoTransition,
};
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::videolayerselector::BaseDebugState;
use common::{Step, go_float, run_part};
use serde_json::{Value, json};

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

fn int(value: &Value) -> i64 {
    value
        .as_i64()
        .unwrap_or_else(|| panic!("{value} is no int64"))
}

fn number(value: &Value) -> i32 {
    i32::try_from(int(value)).unwrap_or_else(|_| panic!("{value} is no int32"))
}

fn list(value: &Value) -> &[Value] {
    value
        .as_array()
        .unwrap_or_else(|| panic!("{value} is no list"))
}

fn layer(value: &Value) -> VideoLayer {
    match list(value) {
        [spatial, temporal] => VideoLayer {
            spatial: number(spatial),
            temporal: number(temporal),
        },
        _ => panic!("{value} is no layer"),
    }
}

/// `null` is Go's nil slice.
fn available(value: &Value) -> Vec<i32> {
    if value.is_null() {
        return Vec::new();
    }
    list(value).iter().map(number).collect()
}

fn bitrates(value: &Value) -> Bitrates {
    let mut table: Bitrates = [[0; 4]; 3];
    let rows = list(value);
    assert_eq!(rows.len(), table.len(), "{value} has other spatial layers");
    for (row, values) in table.iter_mut().zip(rows) {
        let values = list(values);
        assert_eq!(values.len(), row.len(), "{value} has other temporal layers");
        for (bitrate, value) in row.iter_mut().zip(values) {
            *bitrate = int(value);
        }
    }
    table
}

fn layer_value(layer: VideoLayer) -> Value {
    let VideoLayer { spatial, temporal } = layer;
    json!([spatial, temporal])
}

fn reason_value(reason: VideoPauseReason) -> Value {
    json!(match reason {
        VideoPauseReason::None => "none",
        VideoPauseReason::Muted => "muted",
        VideoPauseReason::PubMuted => "pub_muted",
        VideoPauseReason::FeedDry => "feed_dry",
        VideoPauseReason::Bandwidth => "bandwidth",
    })
}

fn allocation_value(allocation: VideoAllocation) -> Value {
    // without `..`, here and below, so a new field does not go uncompared
    let VideoAllocation {
        pause_reason,
        is_deficient,
        bandwidth_requested,
        bandwidth_delta,
        bandwidth_needed,
        bitrates,
        target_layer,
        request_layer_spatial,
        max_layer,
        distance_to_desired,
    } = allocation;
    json!([
        reason_value(pause_reason),
        is_deficient,
        bandwidth_requested,
        bandwidth_delta,
        bandwidth_needed,
        bitrates,
        layer_value(target_layer),
        request_layer_spatial,
        layer_value(max_layer),
        go_float(distance_to_desired),
    ])
}

fn transition_value(transition: VideoTransition) -> Value {
    let VideoTransition {
        from,
        to,
        bandwidth_delta,
    } = transition;
    json!([layer_value(from), layer_value(to), bandwidth_delta])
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
            enable_start_at_desired_quality: boolean(&init["enable_start_at_desired_quality"]),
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

/// The outputs of a call that can fail: after `invalid` nothing follows.
fn outputs<T>(result: Result<T, ForwardError>, write: impl FnOnce(T) -> Vec<Value>) -> Vec<Value> {
    match result {
        Ok(value) => write(value),
        Err(ForwardError::Invalid) => vec![json!("invalid")],
    }
}

/// Runs one step of part `forwarderalloc`, all but `advance_to`, and returns its outputs in the
/// order of the README.
fn call(f: &mut Forwarder, name: &str, inputs: &[Value], now: MonoNanos) -> Vec<Value> {
    match (name, inputs) {
        ("set_current", [to]) => {
            f.set_current_layer_for_test(layer(to));
            vec![]
        }
        ("mute", [muted, mutable]) => vec![json!(f.mute(boolean(muted), boolean(mutable)))],
        ("pub_mute", [muted]) => vec![json!(f.pub_mute(boolean(muted)))],
        ("is_muted", []) => vec![json!(f.is_muted())],
        ("is_pub_muted", []) => vec![json!(f.is_pub_muted())],
        ("is_any_muted", []) => vec![json!(f.is_any_muted())],
        ("is_deficient", []) => vec![json!(f.is_deficient())],
        ("pause_reason", []) => vec![reason_value(f.pause_reason())],
        ("set_max_spatial_layer", [to]) => {
            outputs(f.set_max_spatial_layer(number(to)), |(changed, highest)| {
                vec![json!(changed), layer_value(highest)]
            })
        }
        ("set_max_temporal_layer", [to]) => {
            let (changed, highest) = f.set_max_temporal_layer(number(to));
            vec![json!(changed), layer_value(highest)]
        }
        ("set_max_published_layer", [to]) => {
            vec![json!(f.set_max_published_layer(number(to), now))]
        }
        ("set_max_temporal_layer_seen", [to]) => {
            vec![json!(f.set_max_temporal_layer_seen(number(to)))]
        }
        ("maybe_expire_acquire_grace", []) => vec![json!(f.maybe_expire_acquire_grace(now))],
        ("needs_periodic_sync_check", []) => vec![json!(f.needs_periodic_sync_check())],
        ("max_layer", []) => vec![layer_value(f.max_layer())],
        ("current_layer", []) => vec![layer_value(f.current_layer())],
        ("target_layer", []) => vec![layer_value(f.target_layer())],
        ("get_max_subscribed_spatial", []) => vec![json!(f.get_max_subscribed_spatial())],
        ("check_sync", []) => {
            let (locked, requested) = f.check_sync();
            vec![json!(locked), json!(requested)]
        }
        ("resync", []) => {
            f.resync();
            vec![]
        }
        ("restart", []) => {
            f.restart();
            vec![]
        }
        ("bandwidth_requested", [brs]) => outputs(f.bandwidth_requested(&bitrates(brs)), |bits| {
            vec![json!(bits)]
        }),
        ("get_optimal_bandwidth_needed", [brs]) => {
            outputs(f.get_optimal_bandwidth_needed(&bitrates(brs)), |bits| {
                vec![json!(bits)]
            })
        }
        ("distance_to_desired", [layers, brs]) => outputs(
            f.distance_to_desired(&available(layers), &bitrates(brs)),
            |distance| vec![json!(go_float(distance))],
        ),
        ("allocate_optimal", [layers, brs, overshoot, hold]) => outputs(
            f.allocate_optimal(
                &available(layers),
                &bitrates(brs),
                boolean(overshoot),
                boolean(hold),
                now,
            ),
            |allocation| vec![allocation_value(allocation)],
        ),
        ("provisional_allocate_prepare", [layers, brs]) => {
            f.provisional_allocate_prepare(&available(layers), &bitrates(brs));
            vec![]
        }
        ("provisional_allocate_reset", []) => outputs(f.provisional_allocate_reset(), |()| vec![]),
        ("provisional_allocate", [capacity, to, pause, overshoot]) => outputs(
            f.provisional_allocate(int(capacity), layer(to), boolean(pause), boolean(overshoot)),
            |(allocated, bits)| vec![json!(allocated), json!(bits)],
        ),
        ("provisional_allocate_get_cooperative_transition", [overshoot]) => outputs(
            f.provisional_allocate_get_cooperative_transition(boolean(overshoot)),
            |(transition, layers, brs)| {
                vec![transition_value(transition), json!(layers), json!(brs)]
            },
        ),
        ("provisional_allocate_get_best_weighted_transition", []) => outputs(
            f.provisional_allocate_get_best_weighted_transition(),
            |(transition, layers, brs)| {
                vec![transition_value(transition), json!(layers), json!(brs)]
            },
        ),
        ("provisional_allocate_commit", []) => {
            outputs(f.provisional_allocate_commit(), |allocation| {
                vec![allocation_value(allocation)]
            })
        }
        ("allocate_next_higher", [capacity, layers, brs, overshoot]) => outputs(
            f.allocate_next_higher(
                int(capacity),
                &available(layers),
                &bitrates(brs),
                boolean(overshoot),
            ),
            |(allocation, raised)| vec![allocation_value(allocation), json!(raised)],
        ),
        ("get_next_higher_transition", [brs, overshoot]) => outputs(
            f.get_next_higher_transition(&bitrates(brs), boolean(overshoot)),
            |(transition, found)| vec![transition_value(transition), json!(found)],
        ),
        ("pause", [layers, brs]) => {
            outputs(f.pause(&available(layers), &bitrates(brs)), |allocation| {
                vec![allocation_value(allocation)]
            })
        }
        (name, inputs) => panic!("unknown step {name} with {} inputs", inputs.len()),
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
            ("optimal", 2),
            ("optimal_current", 1),
            ("opus", 1),
            ("overshoot", 1),
            ("pause", 2),
            ("random", 1),
            ("setters", 1),
            ("single_layer", 1),
            ("transitions", 2),
        ],
        build,
        step,
        |replay| dump(&replay.forwarder).0,
    );
}
