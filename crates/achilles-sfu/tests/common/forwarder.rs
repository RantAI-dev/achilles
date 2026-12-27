//! The calls of the forwarder that decide on layers, the values they take and give, how the recorder
//! builds a forwarder and what it dumps.

use achilles_sfu::bitrates::Bitrates;
use achilles_sfu::buffer::VideoLayer;
use achilles_sfu::forwarder::{
    CodecMungerDebugState, ForwardError, Forwarder, ForwarderConfig, ForwarderDebugState, Kind,
    Mime, RefInfo, VideoAllocation, VideoAllocationProvisional, VideoLayerMode, VideoPauseReason,
    VideoTransition,
};
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::rtpmunger::RtpMungerState;
use achilles_sfu::videolayerselector::BaseDebugState;
use serde_json::{Value, json};

use super::go_float;
use super::values::{flag, int, keys, list, number};

pub struct Init {
    pub now: MonoNanos,
    pub kind: Kind,
    /// With its clock rate.
    pub codec: Option<(Mime, u32)>,
    pub enable_start_at_desired_quality: bool,
    /// Only a case that has it on names it.
    pub disable_opportunistic_allocation: bool,
}

impl Init {
    pub fn read(init: &Value) -> Self {
        let disable_opportunistic_allocation = init
            .get("disable_opportunistic_allocation")
            .is_some_and(flag);
        let mut names = vec!["codec", "enable_start_at_desired_quality", "kind", "now"];
        if disable_opportunistic_allocation {
            names.push("disable_opportunistic_allocation");
        }
        keys(init, &names);
        Self {
            now: int(&init["now"]),
            kind: match init["kind"].as_str() {
                Some("video") => Kind::Video,
                Some("audio") => Kind::Audio,
                _ => panic!("unknown kind in {init}"),
            },
            codec: match init["codec"].as_str() {
                Some("vp8") => Some((Mime::Vp8, 90_000)),
                Some("opus") => Some((Mime::Opus, 48_000)),
                None if init["codec"].is_null() => None,
                _ => panic!("unknown codec in {init}"),
            },
            enable_start_at_desired_quality: flag(&init["enable_start_at_desired_quality"]),
            disable_opportunistic_allocation,
        }
    }

    /// The forwarder as LiveKit's down track makes it (`downtrack.go:440`), without a codec yet.
    /// One case profile also turns off the opportunistic allocation, which the down track never does.
    pub fn forwarder(&self) -> Forwarder {
        Forwarder::new(
            self.kind,
            ForwarderConfig {
                enable_start_at_desired_quality: self.enable_start_at_desired_quality,
                disable_opportunistic_allocation: self.disable_opportunistic_allocation,
                ..ForwarderConfig::default()
            },
        )
    }
}

pub fn layer(value: &Value) -> VideoLayer {
    match list(value) {
        [spatial, temporal] => VideoLayer {
            spatial: number(spatial),
            temporal: number(temporal),
        },
        _ => panic!("{value} is no layer"),
    }
}

/// `null` is Go's nil slice.
pub fn available(value: &Value) -> Vec<i32> {
    if value.is_null() {
        return Vec::new();
    }
    list(value).iter().map(number).collect()
}

pub fn bitrates(value: &Value) -> Bitrates {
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

pub fn layer_value(layer: VideoLayer) -> Value {
    let VideoLayer { spatial, temporal } = layer;
    json!([spatial, temporal])
}

pub fn reason_value(reason: VideoPauseReason) -> Value {
    json!(match reason {
        VideoPauseReason::None => "none",
        VideoPauseReason::Muted => "muted",
        VideoPauseReason::PubMuted => "pub_muted",
        VideoPauseReason::FeedDry => "feed_dry",
        VideoPauseReason::Bandwidth => "bandwidth",
    })
}

pub fn allocation_value(allocation: VideoAllocation) -> Value {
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

pub fn transition_value(transition: VideoTransition) -> Value {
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

/// The fields of the debug state that the dumps of part `forwarderalloc` do not have: they belong to
/// the packets, or are set when the object is built.
#[derive(Debug, PartialEq)]
pub struct PacketHalf {
    pub mime: Option<Mime>,
    pub clock_rate: u32,
    pub kind: Kind,
    pub skip_reference_ts: bool,
    pub disable_opportunistic_allocation: bool,
    pub last_ssrc: u32,
    pub last_reference_payload_type: i8,
    pub last_switch_ext_incoming_ts: u64,
    pub reference_layer_spatial: i32,
    pub dummy_start_ts_offset: u64,
    pub ref_infos: [RefInfo; 3],
    pub ref_video_layer_mode: VideoLayerMode,
    /// `vls.tls`
    pub temporal_layer_selector: Option<&'static str>,
    pub started: bool,
    pub pre_start_time: Option<MonoNanos>,
    pub start_pending: bool,
    pub ext_first_ts: u64,
    pub packet_temporal: i32,
    pub rtp_munger: RtpMungerState,
    pub codec_munger: CodecMungerDebugState,
}

/// The dump with the keys of part `forwarderalloc`, and the fields it does not have.
pub fn dump(forwarder: &Forwarder) -> (Value, PacketHalf) {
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
    let packets = PacketHalf {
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
    (dumped, packets)
}

/// The outputs of a call that can fail: after `invalid` nothing follows.
pub fn outputs<T>(
    result: Result<T, ForwardError>,
    write: impl FnOnce(T) -> Vec<Value>,
) -> Vec<Value> {
    match result {
        Ok(value) => write(value),
        Err(error) => {
            assert_eq!(error, ForwardError::Invalid);
            vec![json!("invalid")]
        }
    }
}

/// Runs one step of part `forwarderalloc`, all but `advance_to`, and returns its outputs in the
/// order of the README.
pub fn call(f: &mut Forwarder, name: &str, inputs: &[Value], now: MonoNanos) -> Vec<Value> {
    match (name, inputs) {
        ("set_current", [to]) => {
            f.set_current_layer_for_test(layer(to));
            vec![]
        }
        ("mute", [muted, mutable]) => vec![json!(f.mute(flag(muted), flag(mutable)))],
        ("pub_mute", [muted]) => vec![json!(f.pub_mute(flag(muted)))],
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
                flag(overshoot),
                flag(hold),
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
            f.provisional_allocate(int(capacity), layer(to), flag(pause), flag(overshoot)),
            |(allocated, bits)| vec![json!(allocated), json!(bits)],
        ),
        ("provisional_allocate_get_cooperative_transition", [overshoot]) => outputs(
            f.provisional_allocate_get_cooperative_transition(flag(overshoot)),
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
                flag(overshoot),
            ),
            |(allocation, raised)| vec![allocation_value(allocation), json!(raised)],
        ),
        ("get_next_higher_transition", [brs, overshoot]) => outputs(
            f.get_next_higher_transition(&bitrates(brs), flag(overshoot)),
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
