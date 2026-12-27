//! What a handler did, as the case files write it.

use achilles_sfu::bwe::CongestionStateChange;
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::streamallocator::{
    Event, StreamAllocatorDebugState, StreamStateInfo, StreamStateUpdate,
};
use serde_json::{Value, json};

use crate::common;
use crate::common::cluster::cluster_value;
use crate::common::values::list;
use crate::names::{Names, state_name, stream_state_name};

const PING: &str = "periodic_ping";
/// Where `after` has the time of the next ping.
const NEXT_PING: usize = 5;

pub struct Handled {
    pub at: MonoNanos,
    pub event: Event,
    /// The short state after the event before this one.
    pub before: Value,
    pub calls: Vec<Value>,
    /// The calls of Go's `onStreamStateChange`.
    pub updates: Vec<Value>,
    pub after: Value,
}

fn event_name(event: &Event) -> &'static str {
    match event {
        Event::AllocateTrack(_) => "allocate_track",
        Event::AllocateAllTracks => "allocate_all_tracks",
        Event::AdjustState => "adjust_state",
        Event::Estimate(_) => "estimate",
        Event::PeriodicPing => PING,
        Event::ProbeClusterSwitch(_) => "probe_cluster_switch",
        Event::SendProbe(_) => "send_probe",
        Event::PacerProbeObserverClusterComplete(_) => "pacer_probe_observer_cluster_complete",
        Event::Resume(_) => "resume",
        Event::SetAllowPause(_) => "set_allow_pause",
        Event::SetChannelCapacity(_) => "set_channel_capacity",
        Event::CongestionStateChange(_) => "congestion_state_change",
    }
}

/// `count` is how many pings the record stands for.
fn event_input(event: &Event, count: u64, names: &Names) -> Value {
    match event {
        Event::PeriodicPing => json!(count),
        Event::AllocateTrack(id) | Event::Resume(id) => names.track(*id),
        Event::AllocateAllTracks | Event::AdjustState => Value::Null,
        Event::Estimate(number) | Event::SetChannelCapacity(number) | Event::SendProbe(number) => {
            json!(number)
        }
        Event::ProbeClusterSwitch(info) => cluster_value(*info),
        Event::PacerProbeObserverClusterComplete(cluster) => json!(cluster.0),
        Event::SetAllowPause(allow_pause) => json!(allow_pause),
        Event::CongestionStateChange(change) => {
            let CongestionStateChange {
                from,
                to,
                estimated_available_channel_capacity,
            } = *change;
            json!([
                common::bwe::state_name(from),
                common::bwe::state_name(to),
                estimated_available_channel_capacity,
            ])
        }
    }
}

pub fn queue(events: &[Event]) -> Value {
    events.iter().map(event_name).collect()
}

/// The short state after a handler.
pub fn after(state: &StreamAllocatorDebugState, names: &Names) -> Value {
    let tracks: Value = state
        .video_tracks
        .iter()
        .map(|track| {
            json!([
                names.track(track.key.id),
                stream_state_name(track.stream_state),
                track.is_dirty,
            ])
        })
        .collect();
    json!([
        state_name(state.state),
        state.committed_channel_capacity,
        state.active_probe_cluster_id.0,
        state.active_probe_goal_reached,
        state.active_probe_congesting,
        state.next_ping,
        state.ping_interval,
        tracks,
        queue(&state.events_queue),
    ])
}

pub fn update_value(update: &StreamStateUpdate, names: &Names) -> Value {
    let StreamStateUpdate { stream_states } = update;
    let states: Value = stream_states
        .iter()
        .map(|info| {
            let StreamStateInfo {
                participant_id,
                track_id,
                state,
            } = *info;
            json!([
                names.publisher(participant_id),
                names.track(track_id),
                stream_state_name(state),
            ])
        })
        .collect();
    json!(["stream_state_change", states])
}

/// Whether a ping made no call and changed nothing else than the next ping. A new event would be in
/// the queue of its `after`. Such pings one after another are one record.
fn is_quiet_ping(handled: &Handled) -> bool {
    let without_next = |state: &Value| {
        let mut state = state.clone();
        state[NEXT_PING] = Value::Null;
        state
    };
    handled.event == Event::PeriodicPing
        && handled.calls.is_empty()
        && handled.updates.is_empty()
        && without_next(&handled.before) == without_next(&handled.after)
}

/// The calls of one event with those of `onStreamStateChange` between them.
///
/// The port returns these when `process` ends (D-8) and does not tell what the engine heard before
/// and after one. So they take the places they have in Go. Their order, number and content, and
/// those of the other calls, still have to be the same, or one of the places differs.
fn place(calls: Vec<Value>, updates: Vec<Value>, recorded: Option<&Value>) -> Vec<Value> {
    let (mut calls, mut updates) = (calls.into_iter(), updates.into_iter());
    let mut placed = Vec::new();
    for call in recorded.map_or(&[][..], |event| list(&event["calls"])) {
        placed.extend(if call[0] == "stream_state_change" {
            updates.next()
        } else {
            calls.next()
        });
    }
    placed.extend(calls);
    placed.extend(updates);
    placed
}

/// The records of a step. `recorded` are those of Go.
pub fn events(handled: Vec<Handled>, names: &Names, recorded: &Value) -> Value {
    let mut merged: Vec<(Handled, u64)> = Vec::new();
    for next in handled {
        match merged.last_mut() {
            Some((last, count)) if is_quiet_ping(last) && is_quiet_ping(&next) => {
                *last = next;
                *count += 1;
            }
            _ => merged.push((next, 1)),
        }
    }
    merged
        .into_iter()
        .enumerate()
        .map(|(index, (handled, count))| {
            let Handled {
                at,
                event,
                before: _,
                calls,
                updates,
                after,
            } = handled;
            json!({
                "at": at,
                "event": event_name(&event),
                "in": event_input(&event, count, names),
                "calls": place(calls, updates, recorded.get(index)),
                "after": after,
            })
        })
        .collect()
}

#[test]
fn a_ping_that_changes_the_state_has_its_own_record() {
    let state = |cluster: u32, next_ping: u64| {
        json!(["deficient", 0, cluster, false, true, next_ping, 100, [], []])
    };
    let ping = |at, before, after| Handled {
        at,
        event: Event::PeriodicPing,
        before,
        calls: Vec::new(),
        updates: Vec::new(),
        after,
    };
    // the first ends the probe, the other two change nothing
    let handled = vec![
        ping(100, state(2, 100), state(0, 200)),
        ping(200, state(0, 200), state(0, 300)),
        ping(300, state(0, 300), state(0, 400)),
    ];
    let record = |at: u64, count: u64| {
        json!({
            "at": at, "event": PING, "in": count, "calls": [], "after": state(0, at + 100),
        })
    };
    assert_eq!(
        events(handled, &Names::default(), &json!([])),
        json!([record(100, 1), record(300, 2)])
    );
}
