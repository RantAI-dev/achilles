//! The full dump of the case files.

use achilles_sfu::forwarder::Forwarder;
use achilles_sfu::pacer::probe_observer::ProbeObserverState;
use achilles_sfu::streamallocator::{
    AllocatorOutput, Counters, StreamAllocatorConfig, StreamAllocatorDebugState, TrackDebugState,
};
use serde_json::{Value, json};

use crate::common::bwe::remote_state;
use crate::common::cluster::cluster_value;
use crate::common::forwarder::{layer_value, reason_value};
use crate::common::prober::prober_state;
use crate::engine::Engine;
use crate::names::{Names, source_name, state_name, stream_state_name};
use crate::record::queue;

fn forwarder_value(forwarder: &Forwarder) -> Value {
    json!({
        "current_layer": layer_value(forwarder.current_layer()),
        "target_layer": layer_value(forwarder.target_layer()),
        "max_layer": layer_value(forwarder.max_layer()),
        "request_spatial": forwarder.debug_state().vls.request_spatial,
        "is_deficient": forwarder.is_deficient(),
        "pause_reason": reason_value(forwarder.pause_reason()),
    })
}

fn track_value(track: TrackDebugState, engine: &Engine, names: &Names) -> Value {
    // without `..`, here and below, so a new field does not go uncompared
    let TrackDebugState {
        key,
        source,
        is_multi_layered,
        priority,
        publisher_id,
        is_managed,
        max_layer,
        total_packets,
        total_repeated_nacks,
        is_dirty,
        stream_state,
    } = track;
    let down_track = engine.track(key);
    json!({
        "track": names.key_value(key),
        "publisher": names.publisher(publisher_id),
        "source": source_name(source),
        "is_multi_layered": is_multi_layered,
        "priority": priority,
        "is_managed": is_managed,
        "max_layer": layer_value(max_layer),
        "total_packets": total_packets,
        "total_repeated_nacks": total_repeated_nacks,
        "is_dirty": is_dirty,
        "stream_state": stream_state_name(stream_state),
        "probe_cluster_id": down_track.cluster.0,
        "forwarder": forwarder_value(&down_track.forwarder),
    })
}

fn pacer_value(engine: &Engine) -> Value {
    // Go only logs what the counters count
    let ProbeObserverState {
        is_in_probe,
        pci,
        counters: _,
    } = engine.observer.debug_state();
    json!({
        "cluster": cluster_value(pci),
        "is_in_probe": is_in_probe,
        "last_sent_at": engine.last_sent_at,
    })
}

/// `config` is what the allocator was built with. `state_changes` is how often the state changed so
/// far.
pub fn dump(
    state: StreamAllocatorDebugState,
    config: StreamAllocatorConfig,
    state_changes: u32,
    engine: &Engine,
    names: &Names,
) -> Value {
    let StreamAllocatorDebugState {
        config: config_now,
        enabled,
        allow_pause,
        committed_channel_capacity,
        overridden_channel_capacity,
        video_tracks,
        is_allocate_all_pending,
        state,
        active_probe_cluster_id,
        active_probe_goal_reached,
        active_probe_congesting,
        events_queue,
        last_rtt_time,
        ping_generation,
        ping_interval,
        next_ping,
        is_started,
        is_stopped,
        counters,
        output,
        bwe,
        prober,
        prober_next_wake_up,
    } = state;
    // the Go dump has no key for these
    assert_eq!(config_now, config);
    // streamallocator.go:289, :914 and :916
    assert_eq!(ping_generation, u32::from(is_started) + state_changes);
    // no case has a forwarder that panics in Go
    assert_eq!(counters, Counters::default());
    // `process` handed out everything
    assert_eq!(output, AllocatorOutput::default());

    assert_eq!(next_ping.is_some(), is_started);
    let ping = (is_started && !is_stopped)
        .then(|| json!({ "next": next_ping, "interval": ping_interval }));
    let mut prober = prober_state(prober);
    prober["next_run"] = json!(prober_next_wake_up);
    let tracks: Value = video_tracks
        .into_iter()
        .map(|track| track_value(track, engine, names))
        .collect();
    json!({
        "state": state_name(state),
        "enabled": enabled,
        "allow_pause": allow_pause,
        "committed_channel_capacity": committed_channel_capacity,
        "overridden_channel_capacity": overridden_channel_capacity,
        "is_allocate_all_pending": is_allocate_all_pending,
        "active_probe_cluster_id": active_probe_cluster_id.0,
        "active_probe_goal_reached": active_probe_goal_reached,
        "active_probe_congesting": active_probe_congesting,
        "last_rtt_time": last_rtt_time,
        "queue": queue(&events_queue),
        "ping": ping,
        "tracks": tracks,
        "bwe": remote_state(bwe, true),
        "prober": prober,
        "pacer": pacer_value(engine),
    })
}
