//! Part `trackermanager`: the trackers of one published track.

use std::collections::BTreeMap;

use achilles_sfu::streamtracker::StreamTrackerPacketConfig;
use achilles_sfu::streamtrackermanager::{
    Counters, ManagerCall, ManagerEvent, StreamTrackerConfig, StreamTrackerManager,
    StreamTrackerManagerConfig, StreamTrackerManagerState, TrackCodec, TrackInfo, TrackSource,
    TrackType, VideoLayerMode,
};
use serde_json::{Value, json};

use crate::common::values::{flag, int, keys, number};
use crate::common::woken::woken_events;
use crate::common::{Step, go_float, unknown};
use crate::tracker::tracker_value;

const MIME_TYPE: &str = "video/VP8";
const CLOCK_RATE: u32 = 90_000;
const LAYERS: [i32; 3] = [0, 1, 2];

/// The settings of production as the README writes them down, to compare the port's defaults with.
fn production_config(source: TrackSource) -> StreamTrackerConfig {
    let (report_interval, cycle_duration, lowest, higher) = match source {
        TrackSource::ScreenShare => (4_000_000_000, 2_000_000_000, (1, 1), (1, 1)),
        _ => (1_000_000_000, 500_000_000, (1, 4), (5, 20)),
    };
    let packet = |(samples_required, cycles_required)| StreamTrackerPacketConfig {
        samples_required,
        cycles_required,
        cycle_duration,
    };
    StreamTrackerConfig {
        bitrate_report_interval: LAYERS
            .into_iter()
            .map(|layer| (layer, report_interval))
            .collect(),
        packet_tracker: BTreeMap::from([
            (0, packet(lowest)),
            (1, packet(higher)),
            (2, packet(higher)),
        ]),
    }
}

/// A `TrackInfo` for VP8 with one stream per layer, or with all layers in one stream.
fn track_info(source: TrackSource, track: &Value) -> TrackInfo {
    let one_stream = track.get("one_stream").is_some_and(flag);
    keys(
        track,
        if one_stream {
            &["layers", "muted", "one_stream"]
        } else {
            &["layers", "muted"]
        },
    );
    let layers: Vec<i32> = track["layers"]
        .as_array()
        .expect("the layers")
        .iter()
        .map(number)
        .collect();
    TrackInfo {
        track_type: TrackType::Video,
        source,
        muted: flag(&track["muted"]),
        codecs: vec![TrackCodec {
            mime_type: MIME_TYPE.to_owned(),
            video_layer_mode: if one_stream {
                VideoLayerMode::MultipleSpatialLayersPerStream
            } else {
                VideoLayerMode::OneSpatialLayerPerStream
            },
            layers: layers.clone(),
        }],
        layers,
    }
}

fn event_value(event: ManagerEvent) -> Value {
    let ManagerEvent { at, call } = event;
    match call {
        ManagerCall::AvailableLayersChanged => json!([at, "available_layers_changed"]),
        ManagerCall::BitrateAvailabilityChanged => json!([at, "bitrate_available"]),
        ManagerCall::MaxPublishedLayerChanged(layer) => {
            json!([at, "max_published_layer_changed", layer])
        }
        ManagerCall::MaxTemporalLayerSeenChanged(layer) => {
            json!([at, "max_temporal_layer_seen_changed", layer])
        }
        ManagerCall::MaxAvailableLayerChanged(layer) => {
            json!([at, "max_available_layer_changed", layer])
        }
        ManagerCall::BitrateReport {
            available_layers,
            bitrates,
        } => json!([at, "bitrate_report", available_layers, bitrates]),
    }
}

pub struct Run {
    now: i64,
    source: TrackSource,
    /// What the manager was last told.
    track: TrackInfo,
    manager: StreamTrackerManager,
    woken: StreamTrackerManager,
    /// Go counts its warnings for the whole case, the port per tracker, so the counts of the
    /// trackers that are gone are kept here.
    invalid_of_gone: u64,
    /// How often a step asked for the tracker of a layer out of range.
    unexpected: u64,
}

impl Run {
    pub fn new(init: &Value) -> Self {
        keys(init, &["now", "source", "track"]);
        let now = int(&init["now"]);
        let source = match init["source"].as_str() {
            Some("camera") => TrackSource::Camera,
            Some("screen_share") => TrackSource::ScreenShare,
            Some("unknown") => TrackSource::Unknown,
            _ => panic!("unknown source {}", init["source"]),
        };
        let track = track_info(source, &init["track"]);
        let make = || {
            let mut manager = StreamTrackerManager::new(
                track.clone(),
                MIME_TYPE,
                CLOCK_RATE,
                &StreamTrackerManagerConfig::default(),
            );
            manager.start(now);
            manager
        };
        let (manager, woken) = (make(), make());
        Self {
            now,
            source,
            track,
            manager,
            woken,
            invalid_of_gone: 0,
            unexpected: 0,
        }
    }

    /// The same call on both, which have to answer the same.
    fn both<T: PartialEq + std::fmt::Debug>(
        &mut self,
        call: impl Fn(&mut StreamTrackerManager, i64) -> T,
    ) -> T {
        let answer = call(&mut self.manager, self.now);
        assert_eq!(answer, call(&mut self.woken, self.now));
        answer
    }

    fn invalid_of(&mut self, layer: i32) -> u64 {
        self.manager
            .get_tracker(layer)
            .map_or(0, |tracker| tracker.counters().invalid_temporal_layer)
    }

    /// The calls to the listener since the step before, up to and including now.
    fn heard(&mut self) -> Value {
        let events = self.manager.process(self.now);
        let woken = woken_events(
            &mut self.woken,
            self.now,
            StreamTrackerManager::next_wake_up,
            StreamTrackerManager::process,
        );
        assert_eq!(events, woken, "it depends on when the caller asks");
        assert_eq!(self.manager.debug_state(), self.woken.debug_state());
        Value::from(events.into_iter().map(event_value).collect::<Vec<_>>())
    }

    pub fn call(&mut self, step: &Step<'_>) -> Vec<Value> {
        // the output after `calls`, which come first but hold what this call caused too
        let output = match (step.name, step.inputs) {
            ("advance_to", [now]) => {
                let now = int(now);
                assert!(now >= self.now, "the time goes back");
                self.now = now;
                None
            }
            ("add_tracker", [layer]) => {
                let layer = number(layer);
                let added = self.both(|manager, now| manager.add_tracker(layer, now));
                Some(json!(added))
            }
            ("observe", [layer, temporal, pkt_size, payload_size, packets]) => {
                let (layer, temporal): (i32, i32) = (number(layer), number(temporal));
                let pkt_size: usize = number(pkt_size);
                let payload_size: usize = number(payload_size);
                for _ in 0..number::<u32>(packets) {
                    // the packet tracker reads neither the marker nor the timestamp
                    self.both(|manager, now| {
                        manager.observe(now, layer, temporal, pkt_size, payload_size, false, 0);
                    });
                }
                None
            }
            ("remove_tracker", [layer]) => {
                let layer = number(layer);
                self.invalid_of_gone += self.invalid_of(layer);
                self.both(|manager, now| manager.remove_tracker(layer, now))
                    .expect("a layer in range");
                None
            }
            ("remove_all_trackers", []) => {
                for layer in LAYERS {
                    self.invalid_of_gone += self.invalid_of(layer);
                }
                self.both(StreamTrackerManager::remove_all_trackers);
                None
            }
            ("update_track_info", [track]) => {
                self.track = track_info(self.source, track);
                let track = self.track.clone();
                self.both(|manager, now| manager.update_track_info(track.clone(), now));
                None
            }
            ("set_max_expected_spatial_layer", [layer]) => {
                let layer = number(layer);
                let before = self
                    .both(|manager, now| manager.set_max_expected_spatial_layer(layer, now))
                    .expect("a layer in range");
                Some(json!(before))
            }
            ("close", []) => {
                for layer in LAYERS {
                    self.invalid_of_gone += self.invalid_of(layer);
                }
                self.both(StreamTrackerManager::close);
                None
            }
            // the rest only read, and have no list of calls
            ("get_layered_bitrate", []) => {
                let (layers, bitrates) = self.both(|manager, _| manager.get_layered_bitrate());
                return vec![json!(layers), json!(bitrates)];
            }
            ("distance_to_desired", []) => {
                let distance = self.both(|manager, _| go_float(manager.distance_to_desired()));
                return vec![json!(distance)];
            }
            ("has_tracker", [layer]) => {
                let layer: i32 = number(layer);
                self.unexpected += u64::from(!LAYERS.contains(&layer));
                return vec![json!(
                    self.both(|manager, _| { manager.get_tracker(layer).is_some() })
                )];
            }
            ("get_max_published_layer", []) => {
                return vec![json!(
                    self.both(|manager, _| manager.get_max_published_layer())
                )];
            }
            ("get_max_temporal_layer_seen", []) => {
                return vec![json!(
                    self.both(|manager, _| manager.get_max_temporal_layer_seen())
                )];
            }
            _ => unknown(step),
        };
        let mut outputs = vec![self.heard()];
        outputs.extend(output);
        outputs
    }

    pub fn dump(&mut self) -> Value {
        let StreamTrackerManagerState {
            mime_type,
            video_layer_mode,
            clock_rate,
            tracker_config,
            track_info,
            max_published_layer,
            max_temporal_layer_seen,
            trackers,
            available_layers,
            max_expected_layer,
            closed,
        } = self.manager.debug_state();
        // no dump has these, so they are compared with what the manager was made from
        assert_eq!(mime_type, MIME_TYPE);
        assert_eq!(video_layer_mode, self.track.codecs[0].video_layer_mode);
        assert_eq!(clock_rate, CLOCK_RATE);
        let expected = production_config(self.source);
        assert_eq!(tracker_config, expected, "the config of the manager");
        assert_eq!(track_info, self.track, "the track of the manager");
        assert_eq!(
            self.manager.get_max_expected_layer(),
            max_expected_layer,
            "the getter and the field"
        );

        let mut invalid = self.invalid_of_gone;
        let trackers: Vec<Value> = LAYERS
            .into_iter()
            .zip(trackers)
            .map(|(layer, state)| {
                invalid += self.invalid_of(layer);
                let tracker = self.manager.get_tracker(layer);
                assert_eq!(state.as_ref(), tracker.map(|t| t.debug_state()).as_ref());
                tracker.map_or(Value::Null, |tracker| {
                    tracker_value(
                        tracker,
                        expected.packet_tracker[&layer],
                        expected.bitrate_report_interval[&layer],
                    )
                })
            })
            .collect();
        let Counters { unexpected_layer } = self.manager.counters();
        assert_eq!(
            unexpected_layer, self.unexpected,
            "a tracker of a layer out of range"
        );

        json!({
            "muted": track_info.muted,
            "max_published_layer": max_published_layer,
            "max_temporal_layer_seen": max_temporal_layer_seen,
            "trackers": trackers,
            "available_layers": available_layers,
            "max_expected_layer": max_expected_layer,
            "closed": closed,
            "invalid_temporal_layer": invalid,
        })
    }
}
