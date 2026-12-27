// Copyright 2023 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Rust port of pkg/sfu/streamtrackermanager.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: of two ticks at the same instant the status one runs first, a layer out of range is an error and changes nothing, nothing is logged, a second start changes nothing, a new highest published layer is told where the layer is added, mime types are compared without regard to ASCII case, the time is an argument, the caller drives the manager instead of goroutines, the listener's calls are returned, no lock (see below).

//! The trackers of one published track, turned into the layers that are available and the bitrate
//! of each.
//!
//! # Difference from LiveKit
//!
//! Each tracker and the bitrate reporter are goroutines in Go. Here the caller does the waking up,
//! see [`StreamTrackerManager::process`]. When several of them are due at the same instant Go takes
//! them in any order. Here the trackers go first, by layer, each one as [`StreamTracker`] orders its
//! two tickers, and then the reporter. `OnMaxPublishedLayerChanged` is on a goroutine of its own in
//! Go (`:323`). Here it comes where the layer is added. A second [`StreamTrackerManager::start`]
//! changes nothing, where Go would start a second reporter. Mime types are compared without regard
//! to ASCII case, which is what Go's normalisation does for the types it knows. Two types it does not
//! know differ here when their text differs, where Go treats all of them as one unknown type.
//!
//! An index out of range ends the Go process. Here it is [`Invalid`] and nothing changes.
//!
//! # Left out
//!
//! Glue to other parts, the frame tracker and the dependency descriptor:
//! - `StreamTrackerType` and its two values (`:44-51`), and `stream_tracker_type` in the config,
//!   because the packet tracker is the only one here
//! - `StreamTrackerPacketConfig` and `StreamTrackerFrameConfig` of this file (`:53-61`), which
//!   nothing reads, and `frame_tracker` in the config
//! - `SetListener` and `getListener` (`:185-196`), because the calls are returned
//! - `createStreamTrackerFrame` (`:212-224`)
//! - `AddDependencyDescriptorTrackers` (`:226-250`) and the field `ddTracker`, which is why
//!   `AddTracker` and `RemoveAllTrackers` have no branch for it

use std::collections::BTreeMap;

use crate::bitrates::Bitrates;
use crate::buffer::{
    DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER, INVALID_LAYER_SPATIAL,
    INVALID_LAYER_TEMPORAL, VideoLayer,
};
use crate::packet::MonoNanos;
use crate::streamtracker::{
    StreamStatus, StreamTracker, StreamTrackerPacket, StreamTrackerPacketConfig,
    StreamTrackerParams, StreamTrackerState, TrackerCall,
    default_stream_tracker_packet_config_screenshare, default_stream_tracker_packet_config_video,
};

/// `buffer.DefaultMaxLayerSpatial + 1`.
const SPATIAL_LAYERS: usize = 3;
/// `buffer.DefaultMaxLayerTemporal + 1`.
const TEMPORAL_LAYERS: usize = 4;
const _: () = assert!(DEFAULT_MAX_LAYER_SPATIAL == 2 && DEFAULT_MAX_LAYER_TEMPORAL == 3);
/// Every spatial and temporal layer, lowest first, as the number a layer has.
const SPATIAL: [i32; SPATIAL_LAYERS] = [0, 1, 2];
const TEMPORAL: [i32; TEMPORAL_LAYERS] = [0, 1, 2, 3];

/// The bitrate reporter's ticker (`:653`), in nanoseconds.
const BITRATE_REPORTER_INTERVAL: i64 = 1_000_000_000;

// streamtrackermanager.go:63-68
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StreamTrackerConfig {
    /// Nanoseconds, by spatial layer.
    pub bitrate_report_interval: BTreeMap<i32, i64>,
    /// By spatial layer.
    pub packet_tracker: BTreeMap<i32, StreamTrackerPacketConfig>,
}

fn every_layer(interval: i64) -> BTreeMap<i32, i64> {
    BTreeMap::from([(0, interval), (1, interval), (2, interval)])
}

// streamtrackermanager.go:70-81, DefaultStreamTrackerConfigVideo
#[must_use]
pub fn default_stream_tracker_config_video() -> StreamTrackerConfig {
    StreamTrackerConfig {
        bitrate_report_interval: every_layer(1_000_000_000),
        packet_tracker: default_stream_tracker_packet_config_video(),
    }
}

// streamtrackermanager.go:83-92, DefaultStreamTrackerConfigScreenshare
#[must_use]
pub fn default_stream_tracker_config_screenshare() -> StreamTrackerConfig {
    StreamTrackerConfig {
        bitrate_report_interval: every_layer(4_000_000_000),
        packet_tracker: default_stream_tracker_packet_config_screenshare(),
    }
}

// streamtrackermanager.go:97-100
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamTrackerManagerConfig {
    pub video: StreamTrackerConfig,
    pub screenshare: StreamTrackerConfig,
}

// streamtrackermanager.go:102-108, DefaultStreamTrackerManagerConfig
impl Default for StreamTrackerManagerConfig {
    fn default() -> Self {
        Self {
            video: default_stream_tracker_config_video(),
            screenshare: default_stream_tracker_config_screenshare(),
        }
    }
}

/// `livekit.TrackType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TrackType {
    #[default]
    Audio,
    Video,
    Data,
}

/// `livekit.TrackSource`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TrackSource {
    #[default]
    Unknown,
    Camera,
    Microphone,
    ScreenShare,
    ScreenShareAudio,
}

/// `livekit.VideoLayer_Mode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VideoLayerMode {
    #[default]
    Unused,
    OneSpatialLayerPerStream,
    MultipleSpatialLayersPerStream,
    OneSpatialLayerPerStreamIncompleteRtcpSr,
}

/// What the manager reads of `livekit.SimulcastCodecInfo`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TrackCodec {
    pub mime_type: String,
    pub video_layer_mode: VideoLayerMode,
    /// The spatial layer of each of its layers.
    pub layers: Vec<i32>,
}

/// What the manager reads of `livekit.TrackInfo`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TrackInfo {
    pub track_type: TrackType,
    pub source: TrackSource,
    pub muted: bool,
    pub codecs: Vec<TrackCodec>,
    /// The spatial layer of each of the track's layers.
    pub layers: Vec<i32>,
}

// buffer/videolayerutils.go:377-387, GetVideoLayerModeForMimeType
fn video_layer_mode_for_mime_type(mime_type: &str, ti: &TrackInfo) -> VideoLayerMode {
    ti.codecs
        .iter()
        .find(|codec| codec.mime_type.eq_ignore_ascii_case(mime_type))
        .map_or(VideoLayerMode::Unused, |codec| codec.video_layer_mode)
}

// buffer/videolayerutils.go:389-403, GetVideoLayersForMimeType
fn video_layers_for_mime_type<'a>(mime_type: &str, ti: &'a TrackInfo) -> &'a [i32] {
    ti.codecs
        .iter()
        .find(|codec| codec.mime_type.eq_ignore_ascii_case(mime_type))
        .map(|codec| codec.layers.as_slice())
        .filter(|layers| !layers.is_empty())
        .unwrap_or(&ti.layers)
}

/// An input for which Go's index is out of range.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Invalid;

impl std::fmt::Display for Invalid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("layer out of range")
    }
}

impl std::error::Error for Invalid {}

/// What Go logs as an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counters {
    /// `:366`, a tracker asked for a layer that cannot be.
    pub unexpected_layer: u64,
}

// streamtrackermanager.go:33-40
/// A call Go makes to its `StreamTrackerManagerListener`, with the time it makes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagerEvent {
    pub at: MonoNanos,
    pub call: ManagerCall,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagerCall {
    AvailableLayersChanged,
    BitrateAvailabilityChanged,
    MaxPublishedLayerChanged(i32),
    MaxTemporalLayerSeenChanged(i32),
    MaxAvailableLayerChanged(i32),
    BitrateReport {
        available_layers: Vec<i32>,
        bitrates: Bitrates,
    },
}

// streamtrackermanager.go:121-144
/// Every function that takes the time, which never goes back, first does what was due up to and
/// including it. After any call that changes something, take the listener's calls with
/// [`StreamTrackerManager::process`]. The functions that only read answer as of the last call that
/// took the time.
#[derive(Debug, Clone)]
pub struct StreamTrackerManager {
    mime_type: String,
    video_layer_mode: VideoLayerMode,
    clock_rate: u32,

    tracker_config: StreamTrackerConfig,

    track_info: TrackInfo,
    max_published_layer: i32,
    max_temporal_layer_seen: i32,

    trackers: [Option<StreamTracker>; SPATIAL_LAYERS],

    available_layers: Vec<i32>,
    max_expected_layer: i32,

    closed: bool,

    /// When the bitrate reporter's ticker ticks next, `None` when there is no reporter.
    next_report: Option<MonoNanos>,
    events: Vec<ManagerEvent>,
    counters: Counters,
}

/// Every field of the Go struct but the logger, the lock and the listener, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamTrackerManagerState {
    pub mime_type: String,
    pub video_layer_mode: VideoLayerMode,
    pub clock_rate: u32,
    pub tracker_config: StreamTrackerConfig,
    pub track_info: TrackInfo,
    pub max_published_layer: i32,
    pub max_temporal_layer_seen: i32,
    pub trackers: [Option<StreamTrackerState>; SPATIAL_LAYERS],
    pub available_layers: Vec<i32>,
    pub max_expected_layer: i32,
    pub closed: bool,
}

/// The place of a spatial layer in the trackers, `None` when there is none.
fn index(layer: i32) -> Option<usize> {
    usize::try_from(layer)
        .ok()
        .filter(|index| *index < SPATIAL_LAYERS)
}

impl StreamTrackerManager {
    // streamtrackermanager.go:146-175
    #[must_use]
    pub fn new(
        track_info: TrackInfo,
        mime_type: &str,
        clock_rate: u32,
        config: &StreamTrackerManagerConfig,
    ) -> Self {
        let tracker_config = match track_info.source {
            TrackSource::ScreenShare => config.screenshare.clone(),
            _ => config.video.clone(),
        };
        let mut manager = Self {
            mime_type: mime_type.to_owned(),
            video_layer_mode: video_layer_mode_for_mime_type(mime_type, &track_info),
            clock_rate,
            tracker_config,
            track_info,
            max_published_layer: INVALID_LAYER_SPATIAL,
            max_temporal_layer_seen: INVALID_LAYER_TEMPORAL,
            trackers: [None, None, None],
            available_layers: Vec::new(),
            max_expected_layer: INVALID_LAYER_SPATIAL,
            closed: false,
            next_report: None,
            events: Vec::new(),
            counters: Counters::default(),
        };
        manager.max_expected_layer_from_track_info(true);
        manager
    }

    // streamtrackermanager.go:177-181, and :652-654 for the reporter's ticker
    pub fn start(&mut self, now: MonoNanos) {
        self.wake_up_until(now);

        if self.track_info.track_type == TrackType::Video
            && !self.closed
            && self.next_report.is_none()
        {
            self.next_report = now.checked_add(BITRATE_REPORTER_INTERVAL);
        }
    }

    // streamtrackermanager.go:183-186
    pub fn close(&mut self, now: MonoNanos) {
        self.wake_up_until(now);

        self.closed = true;
        self.next_report = None;
        self.remove_all_trackers(now);
    }

    // streamtrackermanager.go:198-210
    fn create_stream_tracker_packet(&self, layer: i32) -> Option<StreamTrackerPacket> {
        self.tracker_config
            .packet_tracker
            .get(&layer)
            .map(|config| StreamTrackerPacket::new(*config))
    }

    // streamtrackermanager.go:252-331
    /// Makes the tracker of a spatial layer, if there is none. `false` when there is none after the
    /// call: the layer is out of range or has no config, or the manager is closed.
    pub fn add_tracker(&mut self, layer: i32, now: MonoNanos) -> bool {
        self.wake_up_until(now);

        let Some(at) = index(layer) else {
            return false;
        };
        if matches!(self.trackers.get(at), Some(Some(_))) {
            return true;
        }

        let Some(&bitrate_report_interval) =
            self.tracker_config.bitrate_report_interval.get(&layer)
        else {
            return false;
        };
        let Some(stream_tracker_impl) = self.create_stream_tracker_packet(layer) else {
            return false;
        };
        let mut tracker = StreamTracker::new(StreamTrackerParams {
            stream_tracker_impl,
            bitrate_report_interval,
        });

        if self.closed {
            return false;
        }
        let paused = self.track_info.muted;

        if layer > self.max_published_layer {
            self.max_published_layer = layer;
            self.notify(now, ManagerCall::MaxPublishedLayerChanged(layer));
        }

        tracker.set_paused(paused, now);
        tracker.start();
        if let Some(slot) = self.trackers.get_mut(at) {
            *slot = Some(tracker);
        }
        self.hear_tracker(at, layer, now);
        true
    }

    // streamtrackermanager.go:333-342
    /// The layer stays in the available layers, as in Go.
    pub fn remove_tracker(&mut self, layer: i32, now: MonoNanos) -> Result<(), Invalid> {
        // before the wake-up, so that an invalid call does not run the ticks that are due
        let at = index(layer).ok_or(Invalid)?;
        self.wake_up_until(now);

        if let Some(mut tracker) = self.trackers.get_mut(at).and_then(Option::take) {
            tracker.stop(now);
        }
        Ok(())
    }

    // streamtrackermanager.go:344-362
    pub fn remove_all_trackers(&mut self, now: MonoNanos) {
        self.wake_up_until(now);

        let trackers = std::mem::take(&mut self.trackers);
        self.available_layers = Vec::new();

        self.max_expected_layer = INVALID_LAYER_SPATIAL;
        self.max_expected_layer_from_track_info(true);

        for mut tracker in trackers.into_iter().flatten() {
            tracker.stop(now);
        }
    }

    // streamtrackermanager.go:364-373
    pub fn get_tracker(&mut self, layer: i32) -> Option<&StreamTracker> {
        let Some(at) = index(layer) else {
            self.counters.unexpected_layer = self.counters.unexpected_layer.saturating_add(1);
            return None;
        };
        self.trackers.get(at).and_then(Option::as_ref)
    }

    /// A packet of a spatial layer arrived, for [`StreamTracker::observe`]. Without a tracker for
    /// the layer nothing happens. Go's receiver calls `AddTracker` before the first one.
    #[expect(clippy::too_many_arguments, reason = "the values Go passes, and time")]
    pub fn observe(
        &mut self,
        now: MonoNanos,
        layer: i32,
        temporal_layer: i32,
        pkt_size: usize,
        payload_size: usize,
        has_marker: bool,
        ts: u32,
    ) {
        self.wake_up_until(now);

        let Some(at) = index(layer) else {
            return;
        };
        if let Some(Some(tracker)) = self.trackers.get_mut(at) {
            tracker.observe(now, temporal_layer, pkt_size, payload_size, has_marker, ts);
            self.hear_tracker(at, layer, now);
        }
    }

    // streamtrackermanager.go:375-385
    fn set_paused(&mut self, paused: bool, now: MonoNanos) {
        for (at, layer) in SPATIAL.into_iter().enumerate() {
            if let Some(Some(tracker)) = self.trackers.get_mut(at) {
                tracker.set_paused(paused, now);
                self.hear_tracker(at, layer, now);
            }
        }
    }

    // streamtrackermanager.go:387-396
    pub fn update_track_info(&mut self, ti: TrackInfo, now: MonoNanos) {
        self.wake_up_until(now);

        self.track_info = ti;
        self.max_expected_layer_from_track_info(false);

        let paused = self.track_info.muted;

        self.set_paused(paused, now);
    }

    // streamtrackermanager.go:398-430
    /// Returns the layer expected before.
    pub fn set_max_expected_spatial_layer(
        &mut self,
        layer: i32,
        now: MonoNanos,
    ) -> Result<i32, Invalid> {
        // the first and the last index of Go's loop, before the wake-up as in `remove_tracker`
        let prev = self.max_expected_layer;
        if layer > prev && (index(prev.wrapping_add(1)).is_none() || index(layer).is_none()) {
            return Err(Invalid);
        }
        self.wake_up_until(now);

        if layer <= prev {
            // some higher layer(s) expected to stop, nothing else to do
            self.max_expected_layer = layer;
            return Ok(prev);
        }

        //
        // Some higher layer is expected to start.
        // If the layer was not detected as stopped (i.e. it is still in available layers),
        // resetting tracker will declare layer available afresh. That's fine as it will be
        // a no-op in available layers handling.
        //
        self.max_expected_layer = layer;

        for (at, spatial) in SPATIAL.into_iter().enumerate() {
            if spatial > prev
                && spatial <= layer
                && let Some(Some(tracker)) = self.trackers.get_mut(at)
            {
                tracker.reset(now);
                self.hear_tracker(at, spatial, now);
            }
        }

        Ok(prev)
    }

    // streamtrackermanager.go:122-135, the field Go's methods read
    /// The highest spatial layer the publisher is expected to send, -1 for none. Go has no method
    /// for it.
    #[must_use]
    pub fn get_max_expected_layer(&self) -> i32 {
        self.max_expected_layer
    }

    // streamtrackermanager.go:432-484
    /// How far the best layer seen is from the best layer expected, in spatial layers.
    #[must_use]
    pub fn distance_to_desired(&self) -> f64 {
        if self.track_info.muted || self.max_expected_layer < 0 || self.max_temporal_layer_seen < 0
        {
            return 0.0;
        }

        let (al, brs) = self.get_layered_bitrate();

        let mut max_layer = INVALID_LAYER;
        'done: for (&spatial, temporal_brs) in SPATIAL.iter().zip(&brs).rev() {
            for (&temporal, br) in TEMPORAL.iter().zip(temporal_brs).rev() {
                if *br != 0 {
                    max_layer = VideoLayer { spatial, temporal };
                    break 'done;
                }
            }
        }

        // before bit rate measurement is available, stream tracker could declare layer seen, account for that
        for layer in al {
            if layer > max_layer.spatial {
                max_layer.spatial = layer;
                // till bit rate measurement is available, assume max seen as temporal
                max_layer.temporal = self.max_temporal_layer_seen;
            }
        }

        let adjusted_max_layers = if max_layer.is_valid() {
            max_layer
        } else {
            VideoLayer {
                spatial: 0,
                temporal: 0,
            }
        };

        let temporal_layers = self.max_temporal_layer_seen.wrapping_add(1);
        let mut distance = self
            .max_expected_layer
            .wrapping_sub(adjusted_max_layers.spatial)
            .wrapping_mul(temporal_layers)
            .wrapping_add(
                self.max_temporal_layer_seen
                    .wrapping_sub(adjusted_max_layers.temporal),
            );
        if !max_layer.is_valid() {
            distance = distance.wrapping_add(1);
        }

        f64::from(distance) / f64::from(temporal_layers)
    }

    // streamtrackermanager.go:486-491
    #[must_use]
    pub fn get_max_published_layer(&self) -> i32 {
        self.max_published_layer
    }

    // streamtrackermanager.go:493-534, GetLayeredBitrate and getLayeredBitrateLocked
    /// The available layers, lowest first, and the bitrates.
    #[must_use]
    pub fn get_layered_bitrate(&self) -> (Vec<i32>, Bitrates) {
        let mut br: Bitrates = [[0; TEMPORAL_LAYERS]; SPATIAL_LAYERS];

        for ((layer, tracker), temporal_brs) in SPATIAL.iter().zip(&self.trackers).zip(&mut br) {
            if let Some(tracker) = tracker
                && self.available_layers.contains(layer)
            {
                *temporal_brs = tracker.bitrate_temporal_cumulative();
            }
        }

        // accumulate bitrates for SVC streams without dependency descriptor
        if self.video_layer_mode == VideoLayerMode::MultipleSpatialLayersPerStream {
            let mut upper: &mut [[i64; TEMPORAL_LAYERS]] = &mut br;
            while let Some((top, lower)) = upper.split_last_mut() {
                for (j, br) in top.iter_mut().enumerate().rev() {
                    if *br != 0 {
                        for below in lower.iter().rev() {
                            *br = br.wrapping_add(below.get(j).copied().unwrap_or(0));
                        }
                    }
                }
                upper = lower;
            }
        }

        (self.available_layers.clone(), br)
    }

    fn notify(&mut self, at: MonoNanos, call: ManagerCall) {
        self.events.push(ManagerEvent { at, call });
    }

    // streamtrackermanager.go:536-562
    fn add_available_layer(&mut self, layer: i32, at: MonoNanos) {
        if self.available_layers.contains(&layer) {
            return;
        }

        self.available_layers.push(layer);
        self.available_layers.sort_unstable();

        // check if new layer is the max layer
        let is_max_layer_change = self.available_layers.last() == Some(&layer);

        self.notify(at, ManagerCall::AvailableLayersChanged);

        if is_max_layer_change {
            self.notify(at, ManagerCall::MaxAvailableLayerChanged(layer));
        }
    }

    // streamtrackermanager.go:564-592
    fn remove_available_layer(&mut self, layer: i32, at: MonoNanos) {
        let prev_max_layer = self
            .available_layers
            .last()
            .copied()
            .unwrap_or(INVALID_LAYER_SPATIAL);

        self.available_layers.retain(|l| *l != layer);
        self.available_layers.sort_unstable();

        let cur_max_layer = self
            .available_layers
            .last()
            .copied()
            .unwrap_or(INVALID_LAYER_SPATIAL);

        // need to immediately switch off unavailable layers
        self.notify(at, ManagerCall::AvailableLayersChanged);

        // if maxLayer was removed, send the new maxLayer
        if cur_max_layer != prev_max_layer {
            self.notify(at, ManagerCall::MaxAvailableLayerChanged(cur_max_layer));
        }
    }

    // streamtrackermanager.go:594-620, maxExpectedLayerFromTrackInfo and its locked form
    fn max_expected_layer_from_track_info(&mut self, force: bool) {
        let max_expected_layer = video_layers_for_mime_type(&self.mime_type, &self.track_info)
            .iter()
            .copied()
            .fold(INVALID_LAYER_SPATIAL, i32::max);

        // when max expected is higher than current max, trackers are reset
        // which allows a layer start to be detected on initial packets from that higher layer,
        // so update max only on track info max being lower than current max
        if force || max_expected_layer < self.max_expected_layer {
            self.max_expected_layer = max_expected_layer;
        }
    }

    // streamtrackermanager.go:622-627
    #[must_use]
    pub fn get_max_temporal_layer_seen(&self) -> i32 {
        self.max_temporal_layer_seen
    }

    // streamtrackermanager.go:629-650
    fn update_max_temporal_layer_seen(&mut self, brs: &Bitrates, at: MonoNanos) {
        let max_temporal_layer_seen = TEMPORAL
            .into_iter()
            .enumerate()
            .rev()
            .find(|&(t, _)| brs.iter().any(|spatial| spatial.get(t) != Some(&0)))
            .map_or(INVALID_LAYER_TEMPORAL, |(_, temporal)| temporal);

        if max_temporal_layer_seen <= self.max_temporal_layer_seen {
            return;
        }

        self.max_temporal_layer_seen = max_temporal_layer_seen;

        self.notify(
            at,
            ManagerCall::MaxTemporalLayerSeenChanged(max_temporal_layer_seen),
        );
    }

    // streamtrackermanager.go:652-669, the body of the reporter's loop
    fn report_bitrate(&mut self, at: MonoNanos) {
        let (available_layers, bitrates) = self.get_layered_bitrate();
        self.update_max_temporal_layer_seen(&bitrates, at);

        self.notify(
            at,
            ManagerCall::BitrateReport {
                available_layers,
                bitrates,
            },
        );
    }

    // streamtrackermanager.go:295-309, the two functions Go gives each tracker
    /// Takes what a tracker has to say, after something was done with it at `now`.
    fn hear_tracker(&mut self, at: usize, layer: i32, now: MonoNanos) {
        let Some(Some(tracker)) = self.trackers.get_mut(at) else {
            return;
        };
        for event in tracker.process(now) {
            match event.call {
                TrackerCall::StatusChanged(StreamStatus::Stopped) => {
                    self.remove_available_layer(layer, event.at);
                }
                TrackerCall::StatusChanged(StreamStatus::Active) => {
                    self.add_available_layer(layer, event.at);
                }
                TrackerCall::BitrateAvailable => {
                    self.notify(event.at, ManagerCall::BitrateAvailabilityChanged);
                }
            }
        }
    }

    /// Every tick of the trackers and of the reporter up to and including `now`, one instant after
    /// the other.
    fn wake_up_until(&mut self, now: MonoNanos) {
        while let Some(due) = self.next_wake_up().filter(|due| *due <= now) {
            for (at, layer) in SPATIAL.into_iter().enumerate() {
                self.hear_tracker(at, layer, due);
            }
            if self.next_report == Some(due) {
                self.next_report = due.checked_add(BITRATE_REPORTER_INTERVAL);
                self.report_bitrate(due);
            }
        }
    }

    /// When a tracker or the reporter ticks next, `None` when nothing does.
    #[must_use]
    pub fn next_wake_up(&self) -> Option<MonoNanos> {
        self.trackers
            .iter()
            .flatten()
            .filter_map(StreamTracker::next_wake_up)
            .chain(self.next_report)
            .min()
    }

    /// Does every tick up to and including `now`, and returns the calls to the listener since the
    /// last time, in order and each with its own time.
    ///
    /// Call it at [`StreamTrackerManager::next_wake_up`] and after every call that changes
    /// something. What the manager answers then fits the last of the calls; called later, a call of
    /// an earlier instant may be answered with what a later one changed.
    #[must_use = "Go tells its listener about these"]
    pub fn process(&mut self, now: MonoNanos) -> Vec<ManagerEvent> {
        self.wake_up_until(now);

        std::mem::take(&mut self.events)
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> StreamTrackerManagerState {
        StreamTrackerManagerState {
            mime_type: self.mime_type.clone(),
            video_layer_mode: self.video_layer_mode,
            clock_rate: self.clock_rate,
            tracker_config: self.tracker_config.clone(),
            track_info: self.track_info.clone(),
            max_published_layer: self.max_published_layer,
            max_temporal_layer_seen: self.max_temporal_layer_seen,
            trackers: std::array::from_fn(|at| {
                self.trackers
                    .get(at)
                    .and_then(Option::as_ref)
                    .map(StreamTracker::debug_state)
            }),
            available_layers: self.available_layers.clone(),
            max_expected_layer: self.max_expected_layer,
            closed: self.closed,
        }
    }
}

#[cfg(test)]
#[path = "streamtrackermanager_tests.rs"]
mod tests;
