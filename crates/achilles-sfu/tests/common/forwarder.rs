//! The calls of the forwarder that decide on layers, and the values they take and give.

use achilles_sfu::bitrates::Bitrates;
use achilles_sfu::buffer::VideoLayer;
use achilles_sfu::forwarder::{
    ForwardError, Forwarder, VideoAllocation, VideoPauseReason, VideoTransition,
};
use achilles_sfu::packet::MonoNanos;
use serde_json::{Value, json};

use super::go_float;
use super::values::{flag, int, list, number};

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
