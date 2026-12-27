//! Part `streamtracker`: one tracker, one layer.

use achilles_sfu::streamtracker::{
    Counters, StreamStatus, StreamTracker, StreamTrackerPacket, StreamTrackerPacketConfig,
    StreamTrackerPacketState, StreamTrackerParams, StreamTrackerState, TrackerCall, TrackerEvent,
};
use serde_json::{Value, json};

use crate::common::values::{flag, int, keys, number};
use crate::common::woken::woken_events;
use crate::common::{Step, unknown};

pub fn status_name(status: StreamStatus) -> &'static str {
    match status {
        StreamStatus::Active => "active",
        StreamStatus::Stopped => "stopped",
    }
}

fn event_value(event: TrackerEvent) -> Value {
    let TrackerEvent { at, call } = event;
    match call {
        TrackerCall::StatusChanged(status) => json!([at, "status_changed", status_name(status)]),
        TrackerCall::BitrateAvailable => json!([at, "bitrate_available"]),
    }
}

/// The dump of one tracker. The port also holds what Go keeps in `params`, which no dump has, so
/// that is compared with what the tracker was made from.
pub fn tracker_value(
    tracker: &StreamTracker,
    made_from: StreamTrackerPacketConfig,
    report_interval: i64,
) -> Value {
    let StreamTrackerState {
        stream_tracker_impl,
        bitrate_report_interval,
        paused,
        generation,
        status,
        last_notified_status,
        last_bitrate_report,
        bytes_for_bitrate,
        bitrate,
        is_stopped,
    } = tracker.debug_state();
    let StreamTrackerPacketState {
        config,
        count_since_last,
        initialized,
        cycle_count,
    } = stream_tracker_impl;
    assert_eq!(config, made_from, "the config of the tracker");
    assert_eq!(
        bitrate_report_interval, report_interval,
        "the bitrate report interval of the tracker"
    );
    json!({
        "paused": paused,
        "generation": generation,
        "status": status_name(status),
        "last_notified_status": status_name(last_notified_status),
        "last_bitrate_report": last_bitrate_report,
        "bytes_for_bitrate": bytes_for_bitrate,
        "bitrate": bitrate,
        "is_stopped": is_stopped,
        "count_since_last": count_since_last,
        "initialized": initialized,
        "cycle_count": cycle_count,
        "bitrate_temporal_cumulative": tracker.bitrate_temporal_cumulative(),
    })
}

pub struct Run {
    now: i64,
    config: StreamTrackerPacketConfig,
    report_interval: i64,
    tracker: StreamTracker,
    woken: StreamTracker,
}

impl Run {
    pub fn new(init: &Value) -> Self {
        keys(
            init,
            &[
                "now",
                "samples_required",
                "cycles_required",
                "cycle_duration",
                "bitrate_report_interval",
            ],
        );
        let config = StreamTrackerPacketConfig {
            samples_required: number(&init["samples_required"]),
            cycles_required: number(&init["cycles_required"]),
            cycle_duration: int(&init["cycle_duration"]),
        };
        let report_interval = int(&init["bitrate_report_interval"]);
        let make = || {
            let mut tracker = StreamTracker::new(StreamTrackerParams {
                stream_tracker_impl: StreamTrackerPacket::new(config),
                bitrate_report_interval: report_interval,
            });
            tracker.start();
            tracker
        };
        Self {
            now: int(&init["now"]),
            config,
            report_interval,
            tracker: make(),
            woken: make(),
        }
    }

    /// The same call on both.
    fn both(&mut self, call: impl Fn(&mut StreamTracker, i64)) {
        call(&mut self.tracker, self.now);
        call(&mut self.woken, self.now);
    }

    /// The calls to the listener since the step before, up to and including now.
    fn heard(&mut self) -> Value {
        let events = self.tracker.process(self.now);
        let woken = woken_events(
            &mut self.woken,
            self.now,
            StreamTracker::next_wake_up,
            StreamTracker::process,
        );
        assert_eq!(events, woken, "it depends on when the caller asks");
        assert_eq!(self.tracker.debug_state(), self.woken.debug_state());
        Value::from(events.into_iter().map(event_value).collect::<Vec<_>>())
    }

    pub fn call(&mut self, step: &Step<'_>) -> Vec<Value> {
        match (step.name, step.inputs) {
            ("advance_to", [now]) => {
                let now = int(now);
                assert!(now >= self.now, "the time goes back");
                self.now = now;
            }
            ("observe", [temporal, pkt_size, payload_size, has_marker, ts]) => {
                let temporal: i32 = number(temporal);
                let pkt_size: usize = number(pkt_size);
                let payload_size: usize = number(payload_size);
                let (has_marker, ts) = (flag(has_marker), number::<u32>(ts));
                self.both(|tracker, now| {
                    tracker.observe(now, temporal, pkt_size, payload_size, has_marker, ts);
                });
            }
            ("set_paused", [paused]) => {
                let paused = flag(paused);
                self.both(|tracker, now| tracker.set_paused(paused, now));
            }
            ("reset", []) => self.both(StreamTracker::reset),
            ("stop", []) => self.both(StreamTracker::stop),
            // these two only read, and have no list of calls
            ("status", []) => {
                assert_eq!(self.tracker.status(), self.woken.status());
                return vec![json!(status_name(self.tracker.status()))];
            }
            ("bitrate_temporal_cumulative", []) => {
                let bitrates = self.tracker.bitrate_temporal_cumulative();
                assert_eq!(bitrates, self.woken.bitrate_temporal_cumulative());
                return vec![json!(bitrates)];
            }
            _ => unknown(step),
        }
        vec![self.heard()]
    }

    pub fn dump(&mut self) -> Value {
        let mut value = tracker_value(&self.tracker, self.config, self.report_interval);
        let Counters {
            invalid_temporal_layer,
        } = self.tracker.counters();
        value["invalid_temporal_layer"] = json!(invalid_temporal_layer);
        value
    }
}
