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

// Rust port of pkg/sfu/streamallocator/track.go at LiveKit v1.14.1 (8a74bad9). Changed: translated
// to Rust; differences D-2, D-6, D-7.

//! What the allocator knows about one subscribed video, and its calls to the forwarder of it.
//!
//! Go's `Track` calls the down track, which reads the layers, asks the forwarder and tells the key
//! frame requester and the statistics (`downtrack.go:1791-1881`). Here those steps are written out
//! in the function of the track, in the same order.
//!
//! Left out: `WritePaddingRTP` (`:133-135`), which nothing calls, and the `logger`. The three
//! sorters (`:209-281`) are one comparison each, because a slice sorts itself here.

use std::cmp::Ordering;

use super::engine::{EngineAccess, LayerSnapshot, ProbeWrite, PublisherId, TrackKey};
use super::streamallocator::{PRIORITY_DEFAULT_SCREENSHARE, PRIORITY_DEFAULT_VIDEO};
use super::streamstateupdate::StreamState;
use crate::buffer::VideoLayer;
use crate::forwarder::{ForwardError, Forwarder, VideoAllocation, VideoTransition};
use crate::packet::MonoNanos;
use crate::streamtrackermanager::TrackSource;

/// Why a track is skipped in a pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TrackError {
    NoForwarder,
    /// Go panics here (D-6).
    Invalid,
}

impl From<ForwardError> for TrackError {
    fn from(error: ForwardError) -> Self {
        match error {
            ForwardError::Invalid
            // Only the packet calls answer with these two, and the allocator makes none of them.
            | ForwardError::RtpMunger(_)
            | ForwardError::CodecMunger(_) => Self::Invalid,
        }
    }
}

// streamallocator.go:314-319, AddTrackParams, and the max layer Go reads from the down track at
// track.go:59
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AddTrackParams {
    pub source: TrackSource,
    /// 0 for the default of the source.
    pub priority: u8,
    pub is_multi_layered: bool,
    pub publisher_id: PublisherId,
    /// `Forwarder::max_layer` of the track.
    pub max_layer: VideoLayer,
}

// track.go:25-41
#[derive(Debug, Clone, Copy)]
pub(super) struct Track {
    key: TrackKey,
    source: TrackSource,
    is_multi_layered: bool,
    priority: u8,
    publisher_id: PublisherId,

    max_layer: VideoLayer,

    total_packets: u32,
    total_repeated_nacks: u32,

    is_dirty: bool,

    stream_state: StreamState,
}

/// Every field of the Go struct but the logger, and the answer of `IsManaged`, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrackDebugState {
    pub key: TrackKey,
    pub source: TrackSource,
    pub is_multi_layered: bool,
    pub priority: u8,
    pub publisher_id: PublisherId,
    pub is_managed: bool,
    pub max_layer: VideoLayer,
    pub total_packets: u32,
    pub total_repeated_nacks: u32,
    pub is_dirty: bool,
    pub stream_state: StreamState,
}

impl Track {
    // track.go:43-62
    pub(super) fn new(key: TrackKey, params: &AddTrackParams) -> Self {
        let mut t = Self {
            key,
            source: params.source,
            is_multi_layered: params.is_multi_layered,
            priority: 0,
            publisher_id: params.publisher_id,
            max_layer: VideoLayer::default(),
            total_packets: 0,
            total_repeated_nacks: 0,
            is_dirty: false,
            stream_state: StreamState::Inactive,
        };
        t.set_priority(0);
        t.set_max_layer(params.max_layer);

        t
    }

    // track.go:64-71
    pub(super) fn set_dirty(&mut self, is_dirty: bool) -> bool {
        if self.is_dirty == is_dirty {
            return false;
        }

        self.is_dirty = is_dirty;
        true
    }

    // track.go:73-80
    pub(super) fn set_stream_state(&mut self, stream_state: StreamState) -> bool {
        if self.stream_state == stream_state {
            return false;
        }

        self.stream_state = stream_state;
        true
    }

    // track.go:82-84
    pub(super) fn is_subscribe_mutable(&self) -> bool {
        self.stream_state != StreamState::Paused
    }

    // track.go:86-102
    pub(super) fn set_priority(&mut self, priority: u8) -> bool {
        let priority = if priority == 0 {
            match self.source {
                TrackSource::ScreenShare => PRIORITY_DEFAULT_SCREENSHARE,
                _ => PRIORITY_DEFAULT_VIDEO,
            }
        } else {
            priority
        };

        if self.priority == priority {
            return false;
        }

        self.priority = priority;
        true
    }

    // track.go:108-110, DownTrack, and :116-118, ID
    pub(super) fn key(&self) -> TrackKey {
        self.key
    }

    // track.go:112-114
    pub(super) fn is_managed(&self) -> bool {
        self.source != TrackSource::ScreenShare || self.is_multi_layered
    }

    // track.go:120-122
    pub(super) fn publisher_id(&self) -> PublisherId {
        self.publisher_id
    }

    // track.go:124-131
    pub(super) fn set_max_layer(&mut self, layer: VideoLayer) -> bool {
        if self.max_layer == layer {
            return false;
        }

        self.max_layer = layer;
        true
    }

    // track.go:137-139
    pub(super) fn write_probe_packets(
        &self,
        engine: &mut dyn EngineAccess,
        bytes_to_send: i64,
    ) -> ProbeWrite {
        engine.write_probe_packets(self.key, bytes_to_send)
    }

    fn forwarder<'e>(
        &self,
        engine: &'e mut dyn EngineAccess,
    ) -> Result<&'e mut Forwarder, TrackError> {
        engine.forwarder(self.key).ok_or(TrackError::NoForwarder)
    }

    // track.go:141-143, downtrack.go:1805-1811
    pub(super) fn allocate_optimal(
        &self,
        engine: &mut dyn EngineAccess,
        allow_overshoot: bool,
        hold: bool,
        now: MonoNanos,
    ) -> Result<VideoAllocation, TrackError> {
        let LayerSnapshot {
            available_layers,
            bitrates,
        } = engine.layers(self.key);
        let allocation = self.forwarder(engine)?.allocate_optimal(
            &available_layers,
            &bitrates,
            allow_overshoot,
            hold,
            now,
        )?;
        engine.on_allocation(self.key, &allocation, true);
        Ok(allocation)
    }

    // track.go:145-147, downtrack.go:1813-1816
    pub(super) fn provisional_allocate_prepare(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<(), TrackError> {
        let LayerSnapshot {
            available_layers,
            bitrates,
        } = engine.layers(self.key);
        self.forwarder(engine)?
            .provisional_allocate_prepare(&available_layers, &bitrates);
        Ok(())
    }

    // track.go:149-151
    pub(super) fn provisional_allocate_reset(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<(), TrackError> {
        Ok(self.forwarder(engine)?.provisional_allocate_reset()?)
    }

    // track.go:153-155
    pub(super) fn provisional_allocate(
        &self,
        engine: &mut dyn EngineAccess,
        available_channel_capacity: i64,
        layer: VideoLayer,
        allow_pause: bool,
        allow_overshoot: bool,
    ) -> Result<(bool, i64), TrackError> {
        Ok(self.forwarder(engine)?.provisional_allocate(
            available_channel_capacity,
            layer,
            allow_pause,
            allow_overshoot,
        )?)
    }

    // track.go:157-159, downtrack.go:1826-1835
    pub(super) fn provisional_allocate_get_cooperative_transition(
        &self,
        engine: &mut dyn EngineAccess,
        allow_overshoot: bool,
    ) -> Result<VideoTransition, TrackError> {
        let (transition, _, _) = self
            .forwarder(engine)?
            .provisional_allocate_get_cooperative_transition(allow_overshoot)?;
        Ok(transition)
    }

    // track.go:161-163, downtrack.go:1837-1846
    pub(super) fn provisional_allocate_get_best_weighted_transition(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<VideoTransition, TrackError> {
        let (transition, _, _) = self
            .forwarder(engine)?
            .provisional_allocate_get_best_weighted_transition()?;
        Ok(transition)
    }

    // track.go:165-167, downtrack.go:1848-1853
    pub(super) fn provisional_allocate_commit(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<VideoAllocation, TrackError> {
        let allocation = self.forwarder(engine)?.provisional_allocate_commit()?;
        engine.on_allocation(self.key, &allocation, true);
        Ok(allocation)
    }

    // track.go:169-171, downtrack.go:1855-1861
    pub(super) fn allocate_next_higher(
        &self,
        engine: &mut dyn EngineAccess,
        available_channel_capacity: i64,
        allow_overshoot: bool,
    ) -> Result<(VideoAllocation, bool), TrackError> {
        let LayerSnapshot {
            available_layers,
            bitrates,
        } = engine.layers(self.key);
        let (allocation, boosted) = self.forwarder(engine)?.allocate_next_higher(
            available_channel_capacity,
            &available_layers,
            &bitrates,
            allow_overshoot,
        )?;
        engine.on_allocation(self.key, &allocation, true);
        Ok((allocation, boosted))
    }

    // track.go:173-175, downtrack.go:1863-1874
    pub(super) fn get_next_higher_transition(
        &self,
        engine: &mut dyn EngineAccess,
        allow_overshoot: bool,
    ) -> Result<(VideoTransition, bool), TrackError> {
        let bitrates = engine.layers(self.key).bitrates;
        Ok(self
            .forwarder(engine)?
            .get_next_higher_transition(&bitrates, allow_overshoot)?)
    }

    // track.go:177-179, downtrack.go:1876-1881
    pub(super) fn pause(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<VideoAllocation, TrackError> {
        let LayerSnapshot {
            available_layers,
            bitrates,
        } = engine.layers(self.key);
        let allocation = self
            .forwarder(engine)?
            .pause(&available_layers, &bitrates)?;
        engine.on_allocation(self.key, &allocation, false);
        Ok(allocation)
    }

    // track.go:181-183
    pub(super) fn is_deficient(&self, engine: &mut dyn EngineAccess) -> Result<bool, TrackError> {
        Ok(self.forwarder(engine)?.is_deficient())
    }

    // track.go:185-187, downtrack.go:1795-1798
    pub(super) fn bandwidth_requested(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<i64, TrackError> {
        let bitrates = engine.layers(self.key).bitrates;
        Ok(self.forwarder(engine)?.bandwidth_requested(&bitrates)?)
    }

    // track.go:189-191, downtrack.go:1800-1803
    pub(super) fn distance_to_desired(
        &self,
        engine: &mut dyn EngineAccess,
    ) -> Result<f64, TrackError> {
        let LayerSnapshot {
            available_layers,
            bitrates,
        } = engine.layers(self.key);
        Ok(self
            .forwarder(engine)?
            .distance_to_desired(&available_layers, &bitrates)?)
    }

    // track.go:193-205
    /// Packets and repeated NACKs since the last call.
    pub(super) fn get_nack_delta(&mut self, engine: &mut dyn EngineAccess) -> (u32, u32) {
        let (total_packets, total_repeated_nacks) = engine.nack_stats(self.key);

        let packet_delta = total_packets.wrapping_sub(self.total_packets);
        self.total_packets = total_packets;

        let nack_delta = total_repeated_nacks.wrapping_sub(self.total_repeated_nacks);
        self.total_repeated_nacks = total_repeated_nacks;

        (packet_delta, nack_delta)
    }

    pub(super) fn debug_state(&self) -> TrackDebugState {
        TrackDebugState {
            key: self.key,
            source: self.source,
            is_multi_layered: self.is_multi_layered,
            priority: self.priority,
            publisher_id: self.publisher_id,
            is_managed: self.is_managed(),
            max_layer: self.max_layer,
            total_packets: self.total_packets,
            total_repeated_nacks: self.total_repeated_nacks,
            is_dirty: self.is_dirty,
            stream_state: self.stream_state,
        }
    }

    // track.go:209-235, TrackSorter
    /// Used to allocate layer by layer. So a track of a higher priority comes earlier, to get an
    /// earlier shot at each layer.
    pub(super) fn by_priority_and_max_layer(&self, other: &Self) -> Ordering {
        other
            .priority
            .cmp(&self.priority)
            .then(other.max_layer.spatial.cmp(&self.max_layer.spatial))
            .then(other.max_layer.temporal.cmp(&self.max_layer.temporal))
    }

    // track.go:237-258, MaxDistanceSorter. The distances are of `self` and `other`.
    /// Used to find a deficient track to probe for while recovering from congestion. So a track of a
    /// higher priority comes earlier, to have a chance to recover sooner.
    pub(super) fn by_max_distance(
        &self,
        distance: f64,
        other: &Self,
        other_distance: f64,
    ) -> Ordering {
        other
            .priority
            .cmp(&self.priority)
            .then(compare_distance(other_distance, distance))
    }

    // track.go:260-281, MinDistanceSorter. The distances are of `self` and `other`.
    /// Used to find excess bandwidth in cooperative allocation. So a track of a lower priority comes
    /// earlier, to contribute bandwidth to tracks of a higher priority.
    pub(super) fn by_min_distance(
        &self,
        distance: f64,
        other: &Self,
        other_distance: f64,
    ) -> Ordering {
        self.priority
            .cmp(&other.priority)
            .then(compare_distance(distance, other_distance))
    }
}

/// A distance is never "not a number": it is divided by the number of temporal layers, and the
/// forwarder answers 0 when there is none. Not `total_cmp`, for which -0 is below 0.
fn compare_distance(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}
