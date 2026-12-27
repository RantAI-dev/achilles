//! Runs the steps of one case.

use std::cell::RefCell;
use std::rc::Rc;

use achilles_sfu::packet::MonoNanos;
use achilles_sfu::streamallocator::{
    AddTrackParams, AllocatorOutput, LayerSnapshot, StateChange, StreamAllocator,
    StreamAllocatorConfig, StreamAllocatorState,
};
use serde_json::{Value, json};

use crate::common::forwarder::{available, bitrates, call as call_forwarder, layer};
use crate::common::values::{flag, int, keys, uint};
use crate::common::{Step, float, unknown};
use crate::dump;
use crate::engine::Engine;
use crate::names::{Names, source};
use crate::record::{Handled, after, events, update_value};

pub struct Run {
    names: Rc<Names>,
    config: StreamAllocatorConfig,
    alloc: StreamAllocator,
    engine: Engine,
    /// What the engine heard and no output has yet.
    calls: Rc<RefCell<Vec<Value>>>,
    handled: Vec<Handled>,
    /// Between `hold` and `release`.
    is_held: bool,
    state: StreamAllocatorState,
    state_changes: u32,
}

impl Run {
    pub fn new(init: &Value) -> Self {
        keys(
            init,
            &[
                "now",
                "enabled",
                "allow_pause",
                "min_channel_capacity",
                "disable_estimation_unmanaged_tracks",
            ],
        );
        let now = int(&init["now"]);
        let config = StreamAllocatorConfig {
            min_channel_capacity: int(&init["min_channel_capacity"]),
            disable_estimation_unmanaged_tracks: flag(&init["disable_estimation_unmanaged_tracks"]),
            ..StreamAllocatorConfig::default()
        };
        let (enabled, allow_pause) = (flag(&init["enabled"]), flag(&init["allow_pause"]));
        let names = Rc::new(Names::default());
        let calls = Rc::new(RefCell::new(Vec::new()));
        Self {
            config,
            alloc: StreamAllocator::new(config, enabled, allow_pause, now).unwrap(),
            engine: Engine::new(Rc::clone(&names), Rc::clone(&calls), now),
            names,
            calls,
            handled: Vec::new(),
            is_held: false,
            state: StreamAllocatorState::Stable,
            state_changes: 0,
        }
    }

    pub fn dump(&self) -> Value {
        dump::dump(
            self.alloc.debug_state(),
            self.config,
            self.state_changes,
            &self.engine,
            &self.names,
        )
    }

    pub fn call(&mut self, step: &Step<'_>) -> Vec<Value> {
        if let Some(outputs) = self.set_up(step) {
            return outputs;
        }

        let recorded = step.outputs.last().expect("the events come last");
        self.engine.play_back(recorded);
        let mut outputs = self.enter(step);
        let mut calls = self.calls.take();
        if !self.is_held {
            self.process();
        }
        // a call outside of a handler, which Go does not make
        calls.extend(self.calls.take());
        outputs.push(Value::from(calls));
        let handled = std::mem::take(&mut self.handled);
        outputs.push(events(handled, &self.names, recorded));
        outputs
    }

    /// The steps that do not call the allocator. `None` for another one.
    fn set_up(&mut self, step: &Step<'_>) -> Option<Vec<Value>> {
        let engine = &mut self.engine;
        let key = |track: &Value| self.names.key(track);
        match (step.name, step.inputs) {
            ("new_track", [track]) => engine.add_track(key(track)),
            ("set_layers", [track, layers, rates]) => {
                engine.track_mut(key(track)).layers = LayerSnapshot {
                    available_layers: available(layers),
                    bitrates: bitrates(rates),
                };
            }
            // D-12: the port knows a track by its key, never by its SSRC
            ("set_ssrcs", [_track, _ssrc, _rtx]) => {}
            ("set_nack_stats", [track, packets, repeated_nacks]) => {
                engine.track_mut(key(track)).nack_stats = (uint(packets), uint(repeated_nacks));
            }
            ("set_rtt", [rtt]) => engine.rtt = (!rtt.is_null()).then(|| float(rtt)),
            // the share decides on the bytes, which are played back
            ("set_probe_write", [track, _share, size]) => {
                engine.track_mut(key(track)).probe_packet = int(size);
            }
            ("forwarder", [track, name, inputs @ ..]) => {
                let name = name.as_str().expect("the name of a step");
                let now = engine.now;
                let forwarder = &mut engine.track_mut(key(track)).forwarder;
                return Some(call_forwarder(forwarder, name, inputs, now));
            }
            ("hold", []) => self.is_held = true,
            ("state", []) => return Some(vec![self.dump()]),
            _ => return None,
        }
        Some(vec![])
    }

    /// The entry calls, up to and without the drain after them. Returns the answer if there is one.
    fn enter(&mut self, step: &Step<'_>) -> Vec<Value> {
        let now = self.engine.now;
        let alloc = &mut self.alloc;
        let key = |track: &Value| self.names.key(track);
        match (step.name, step.inputs) {
            ("start", []) => alloc.start(now),
            ("stop", []) => alloc.stop(&mut self.engine, now),
            ("add_track", [track, from, priority, is_multi_layered, publisher]) => {
                let key = key(track);
                let down_track = self.engine.track_mut(key);
                let params = AddTrackParams {
                    source: source(from),
                    priority: uint(priority),
                    is_multi_layered: flag(is_multi_layered),
                    publisher_id: self.names.publisher_id(publisher),
                    max_layer: down_track.forwarder.max_layer(),
                };
                down_track.cluster = alloc.add_track(key, &params);
                return vec![json!(down_track.cluster.0)];
            }
            ("remove_track", [track]) => alloc.remove_track(key(track)),
            ("set_track_priority", [track, priority]) => {
                alloc.set_track_priority(key(track), uint(priority));
            }
            ("set_allow_pause", [allow_pause]) => alloc.set_allow_pause(flag(allow_pause)),
            ("set_channel_capacity", [capacity]) => alloc.set_channel_capacity(int(capacity)),
            ("on_remb", [bitrate]) => alloc.on_remb(int(bitrate)),
            // D-12: each down track of Go hands on the same report, the port gets it once
            ("on_remb_all", [bitrate, _ssrcs]) => alloc.on_remb(int(bitrate)),
            ("on_available_layers_changed", [track]) => {
                alloc.on_available_layers_changed(key(track));
            }
            ("on_bitrate_availability_changed", [track]) => {
                alloc.on_bitrate_availability_changed(key(track));
            }
            ("on_max_published_spatial_changed", [track]) => {
                alloc.on_max_published_spatial_changed(key(track));
            }
            ("on_max_published_temporal_changed", [track]) => {
                alloc.on_max_published_temporal_changed(key(track));
            }
            ("on_subscription_changed", [track]) => alloc.on_subscription_changed(key(track)),
            ("on_resume", [track]) => alloc.on_resume(key(track)),
            ("on_subscribed_layer_changed", [track, highest]) => {
                alloc.on_subscribed_layer_changed(key(track), layer(highest));
            }
            ("is_subscribe_mutable", [track]) => {
                return vec![json!(alloc.is_subscribe_mutable(key(track).id))];
            }
            ("send_packets", [track, packets, size, is_rtx]) => {
                let completed =
                    self.engine
                        .send(key(track), int(packets), int(size), flag(is_rtx), false);
                if let Some(cluster) = completed {
                    alloc.on_pacer_probe_observer_cluster_complete(cluster);
                }
                return vec![json!(completed.map(|cluster| cluster.0))];
            }
            ("advance_to", [to]) => self.advance(int(to)),
            ("wake_late", [to]) => self.go_to(int(to)),
            ("release", []) => self.is_held = false,
            _ => unknown(step),
        }
        vec![]
    }

    fn go_to(&mut self, now: MonoNanos) {
        assert!(!self.is_held, "no time passes before the release");
        assert!(now >= self.engine.now, "the time goes back");
        self.engine.now = now;
    }

    /// Wakes up at every instant the allocator names.
    fn advance(&mut self, to: MonoNanos) {
        while let Some(at) = self.alloc.next_wake_up().filter(|at| *at <= to) {
            self.go_to(at);
            self.process();
        }
        self.go_to(to);
    }

    fn process(&mut self) {
        let (mut updates, mut changes) = (0, 0);
        let Self {
            names,
            alloc,
            engine,
            calls,
            handled,
            state,
            state_changes,
            ..
        } = self;
        let now = engine.now;
        let mut before = after(&alloc.debug_state(), names);
        let output = alloc.process_observed(engine, now, &mut |alloc, at, event| {
            let after_event = alloc.debug_state();
            let AllocatorOutput {
                stream_state_updates: all_updates,
                state_changes: all_changes,
            } = &after_event.output;
            for change in &all_changes[changes..] {
                let StateChange { from, to } = *change;
                assert!(from == *state && to != from, "{change:?} from {state:?}");
                *state = to;
                *state_changes += 1;
            }
            assert_eq!(*state, after_event.state, "the last change of the state");
            let after = after(&after_event, names);
            handled.push(Handled {
                at,
                event: *event,
                before: std::mem::replace(&mut before, after.clone()),
                calls: calls.take(),
                updates: all_updates[updates..]
                    .iter()
                    .map(|update| update_value(update, names))
                    .collect(),
                after,
            });
            (updates, changes) = (all_updates.len(), all_changes.len());
        });
        assert_eq!(
            (
                output.stream_state_updates.len(),
                output.state_changes.len()
            ),
            (updates, changes),
            "all of the output comes from the handlers"
        );
    }
}
