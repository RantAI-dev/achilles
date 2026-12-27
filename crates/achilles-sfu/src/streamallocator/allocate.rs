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

// Rust port of pkg/sfu/streamallocator/streamallocator.go:931-1318 and 1384-1472 at LiveKit v1.14.1
// (8a74bad9). Changed: translated to Rust; differences D-2, D-6, D-7.

//! Shares the capacity between the tracks.

use super::engine::EngineAccess;
use super::streamallocator::{
    FLAG_ALLOW_OVERSHOOT_EXEMPT_TRACK_WHILE_DEFICIENT, FLAG_ALLOW_OVERSHOOT_IN_CATCHUP,
    FLAG_ALLOW_OVERSHOOT_WHILE_DEFICIENT, FLAG_ALLOW_OVERSHOOT_WHILE_OPTIMAL, StreamAllocator,
    StreamAllocatorState,
};
use super::streamstateupdate::{StreamState, StreamStateUpdate};
use super::track::Track;
use crate::buffer::{
    DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER, VideoLayer,
};
use crate::bwe::CongestionState;
use crate::ccutils::prober::PROBE_CLUSTER_ID_INVALID;
use crate::forwarder::{VideoAllocation, VideoPauseReason, VideoTransition};
use crate::packet::MonoNanos;

/// Go's two loops over the layers, from the lowest up.
fn layers_from_lowest() -> impl Iterator<Item = VideoLayer> {
    (0..=DEFAULT_MAX_LAYER_SPATIAL).flat_map(|spatial| {
        (0..=DEFAULT_MAX_LAYER_TEMPORAL).map(move |temporal| VideoLayer { spatial, temporal })
    })
}

/// What the headroom gave a track, `streamallocator.go:993-1038`.
enum HeadroomResult {
    /// Everything is done, `return` in Go.
    Done,
    /// Nothing fits. The transition is taken again after the attempt.
    NoneFits(VideoTransition),
    /// Skip the track (D-6).
    Skip,
}

impl StreamAllocator {
    // streamallocator.go:931-1085
    /// `idx` is the place of the track in the list.
    ///
    /// D-6: when the forwarder of the track itself fails, the pass ends where it is.
    pub(super) fn allocate_track(
        &mut self,
        engine: &mut dyn EngineAccess,
        idx: usize,
        now: MonoNanos,
    ) {
        // end/abort any probe that may be running when a track specific change needs allocation
        self.maybe_stop_probe(engine, now);

        let Some(track) = self.video_tracks.get_mut(idx) else {
            return;
        };

        // if not deficient, free pass allocate track
        let bwe_congestion_state = self.bwe.congestion_state();
        if !self.enabled
            || (self.state == StreamAllocatorState::Stable
                && !is_deficient_congestion_state(bwe_congestion_state))
            || !track.is_managed()
        {
            let mut update = StreamStateUpdate::default();
            let allocation = self.counters.check(track.allocate_optimal(
                engine,
                FLAG_ALLOW_OVERSHOOT_WHILE_OPTIMAL,
                is_holdable_congestion_state(bwe_congestion_state),
                now,
            ));
            if let Some(allocation) = allocation {
                update_stream_state_change(track, &allocation, &mut update);
            }
            self.maybe_send_update(update);
            return;
        }

        //
        // In DEFICIENT state,
        //   Two possibilities
        //   1. Available headroom is enough to accommodate track that needs change.
        //      Note that the track could be muted, hence stopping.
        //   2. Have to steal bits from other tracks currently streaming.
        //
        //   For both cases, do
        //     a. Find cooperative transition from track that needs allocation.
        //     b. If track is giving back bits, apply the transition and use bits given
        //        back to boost any deficient track(s).
        //
        //   If track needs more bits, i.e. upward transition (may need resume or higher layer subscription),
        //     a. Try to allocate using existing headroom. This can be tried to get the best
        //        possible fit for the available headroom.
        //     b. If there is not enough headroom to allocate anything, ask for best offer from
        //        other tracks that are currently streaming and try to use it. This is done only if the
        //        track needing change is not currently streaming, i. e. it has to be resumed.
        //
        let prepared = track.provisional_allocate_prepare(engine).and_then(|()| {
            track.provisional_allocate_get_cooperative_transition(
                engine,
                FLAG_ALLOW_OVERSHOOT_WHILE_DEFICIENT,
            )
        });
        let Some(transition) = self.counters.check(prepared) else {
            return;
        };

        // downgrade, giving back bits
        if transition.from.greater_than(transition.to) {
            let mut update = StreamStateUpdate::default();
            self.commit(engine, idx, &mut update);
            self.maybe_send_update(update);

            self.adjust_state(engine, now);

            // Use the bits given back to boost deficient track(s).
            // Note layer downgrade may actually have positive delta (i.e. consume more bits)
            // because of when the measurement is done. But, only available headroom after
            // applying the transition will be used to boost deficient track(s).
            self.maybe_boost_deficient_tracks(engine, now);
            return;
        }

        // a no-op transition
        if transition.from == transition.to {
            return;
        }

        // this track is currently not streaming and needs bits to start OR streaming at some layer and wants more bits.
        // NOTE: With co-operative transition, tracks should not be asking for more if already streaming, but handle that case any way.
        // first try an allocation using available headroom, current consumption of this track is discounted to calculate headroom.
        let transition = match self.allocate_in_headroom(engine, idx, transition, now) {
            HeadroomResult::NoneFits(transition) => transition,
            HeadroomResult::Done | HeadroomResult::Skip => return,
        };

        // if there is not enough headroom, try to redistribute starting with tracks that are closest to their desired.
        let mut bandwidth_acquired: i64 = 0;
        let mut contributing_tracks = Vec::new();

        let mut min_distance_sorted = self.get_min_distance_sorted_video_tracks(engine, idx);
        min_distance_sorted.retain(|&other| {
            self.video_tracks.get(other).is_some_and(|t| {
                self.counters
                    .check(t.provisional_allocate_prepare(engine))
                    .is_some()
            })
        });

        for other in min_distance_sorted {
            let Some(t) = self.video_tracks.get(other) else {
                continue;
            };
            let Some(tx) = self
                .counters
                .check(t.provisional_allocate_get_best_weighted_transition(engine))
            else {
                continue;
            };
            if tx.bandwidth_delta < 0 {
                contributing_tracks.push(other);

                bandwidth_acquired =
                    bandwidth_acquired.wrapping_add(tx.bandwidth_delta.wrapping_neg());
                if bandwidth_acquired >= transition.bandwidth_delta {
                    break;
                }
            }
        }

        let mut update = StreamStateUpdate::default();
        if bandwidth_acquired >= transition.bandwidth_delta {
            // commit the tracks that contributed
            for other in contributing_tracks {
                self.commit(engine, other, &mut update);
            }

            // STREAM-ALLOCATOR-TODO if got too much extra, can potentially give it to some deficient track
        }

        // commit the track that needs change if enough could be acquired or pause not allowed
        if !self.allow_pause || bandwidth_acquired >= transition.bandwidth_delta {
            self.commit(engine, idx, &mut update);
        } else {
            // explicitly pause to ensure stream state update happens if a track coming out of mute cannot be allocated
            self.pause(engine, idx, &mut update);
        }

        self.maybe_send_update(update);

        self.adjust_state(engine, now);
    }

    // streamallocator.go:993-1038, a part of allocateTrack
    fn allocate_in_headroom(
        &mut self,
        engine: &mut dyn EngineAccess,
        idx: usize,
        transition: VideoTransition,
        now: MonoNanos,
    ) -> HeadroomResult {
        let available_channel_capacity =
            self.get_available_headroom_without_track(engine, false, idx);
        if available_channel_capacity <= 0 {
            return HeadroomResult::NoneFits(transition);
        }

        let Some(track) = self.video_tracks.get(idx).copied() else {
            return HeadroomResult::Skip;
        };
        // to reset allocation from co-operative transition above and try fresh
        let reset = track.provisional_allocate_reset(engine);
        if self.counters.check(reset).is_none() {
            return HeadroomResult::Skip;
        }

        let mut best_layer = INVALID_LAYER;

        for layer in layers_from_lowest() {
            let allocated = track.provisional_allocate(
                engine,
                available_channel_capacity,
                layer,
                self.allow_pause,
                FLAG_ALLOW_OVERSHOOT_WHILE_DEFICIENT,
            );
            let Some((is_candidate, used_channel_capacity)) = self.counters.check(allocated) else {
                return HeadroomResult::Skip;
            };
            if available_channel_capacity < used_channel_capacity {
                break;
            }

            if is_candidate {
                best_layer = layer;
            }
        }

        if best_layer.is_valid() {
            if best_layer.greater_than(transition.from) {
                // found layer that can fit in available headroom, take it if it is better than existing
                let mut update = StreamStateUpdate::default();
                self.commit(engine, idx, &mut update);
                self.maybe_send_update(update);
            }

            self.adjust_state(engine, now);
            return HeadroomResult::Done;
        }

        // get transition again to reset above allocation attempt using available headroom
        let again = track.provisional_allocate_reset(engine).and_then(|()| {
            track.provisional_allocate_get_cooperative_transition(
                engine,
                FLAG_ALLOW_OVERSHOOT_WHILE_DEFICIENT,
            )
        });
        self.counters
            .check(again)
            .map_or(HeadroomResult::Skip, HeadroomResult::NoneFits)
    }

    /// `ProvisionalAllocateCommit` and `updateStreamStateChange`, which always come together.
    fn commit(
        &mut self,
        engine: &mut dyn EngineAccess,
        idx: usize,
        update: &mut StreamStateUpdate,
    ) {
        let Some(track) = self.video_tracks.get_mut(idx) else {
            return;
        };
        if let Some(allocation) = self
            .counters
            .check(track.provisional_allocate_commit(engine))
        {
            update_stream_state_change(track, &allocation, update);
        }
    }

    /// `Pause` and `updateStreamStateChange`, which always come together.
    fn pause(&mut self, engine: &mut dyn EngineAccess, idx: usize, update: &mut StreamStateUpdate) {
        let Some(track) = self.video_tracks.get_mut(idx) else {
            return;
        };
        if let Some(allocation) = self.counters.check(track.pause(engine)) {
            update_stream_state_change(track, &allocation, update);
        }
    }

    // streamallocator.go:1087-1100
    /// As in Go, the active cluster stays set, and a second call ends it again.
    pub(super) fn maybe_stop_probe(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        if self.active_probe_cluster_id == PROBE_CLUSTER_ID_INVALID {
            return;
        }

        let pci = engine.end_probe_cluster(self.active_probe_cluster_id, now);

        for track in &self.video_tracks {
            engine.swap_probe_cluster_id(track.key(), pci.id, PROBE_CLUSTER_ID_INVALID);
        }

        self.bwe.probe_cluster_done(pci, now);
        self.prober.reset(&pci, self.before_prober_wake_up(now));
    }

    // streamallocator.go:1102-1147
    pub(super) fn maybe_boost_deficient_tracks(
        &mut self,
        engine: &mut dyn EngineAccess,
        now: MonoNanos,
    ) {
        let mut available_channel_capacity = self.get_available_headroom(engine, false);
        if available_channel_capacity <= 0 {
            return;
        }

        let mut update = StreamStateUpdate::default();

        let mut sorted_tracks = self.get_max_distance_sorted_deficient_video_tracks(engine);
        while let Some(allocation) = self.boost_first(
            engine,
            &sorted_tracks,
            available_channel_capacity,
            &mut update,
        ) {
            available_channel_capacity =
                available_channel_capacity.wrapping_sub(allocation.bandwidth_delta);
            if available_channel_capacity <= 0 {
                break;
            }

            // sort again as the track that was just boosted could still be farthest from its desired
            sorted_tracks = self.get_max_distance_sorted_deficient_video_tracks(engine);
        }

        self.maybe_send_update(update);

        self.adjust_state(engine, now);
    }

    // streamallocator.go:1119-1137, one round of the boost loop
    /// Boosts the first track that takes a step. `None` when all were tried or there is none.
    fn boost_first(
        &mut self,
        engine: &mut dyn EngineAccess,
        sorted_tracks: &[usize],
        available_channel_capacity: i64,
        update: &mut StreamStateUpdate,
    ) -> Option<VideoAllocation> {
        for &idx in sorted_tracks {
            let Some(track) = self.video_tracks.get_mut(idx) else {
                continue;
            };
            let Some((allocation, boosted)) = self.counters.check(track.allocate_next_higher(
                engine,
                available_channel_capacity,
                FLAG_ALLOW_OVERSHOOT_IN_CATCHUP,
            )) else {
                continue;
            };
            if boosted {
                update_stream_state_change(track, &allocation, update);
                return Some(allocation);
            }
        }

        None
    }

    // streamallocator.go:1149-1235
    pub(super) fn allocate_all_tracks(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        if !self.enabled {
            // nothing else to do when disabled
            return;
        }

        //
        // Goals:
        //   1. Stream as many tracks as possible, i.e. no pauses.
        //   2. Try to give fair allocation to all track.
        //
        // Start with the lowest layer and give each track a chance at that layer and keep going up.
        // As long as there is enough bandwidth for tracks to stream at the lowest layer, the first goal is achieved.
        //
        // Tracks that have higher subscribed layer can use any additional available bandwidth. This tried to achieve the second goal.
        //
        // If there is not enough bandwidth even for the lowest layer, tracks at lower priorities will be paused.
        //
        let mut update = StreamStateUpdate::default();

        let mut available_channel_capacity = self.get_available_channel_capacity(true);

        //
        // This pass is to find out if there is any leftover channel capacity after allocating exempt tracks.
        // Exempt tracks are given optimal allocation (i. e. no bandwidth constraint) so that they do not fail allocation.
        //
        for track in &mut self.video_tracks {
            if track.is_managed() {
                continue;
            }

            let Some(allocation) = self.counters.check(track.allocate_optimal(
                engine,
                FLAG_ALLOW_OVERSHOOT_EXEMPT_TRACK_WHILE_DEFICIENT,
                false,
                now,
            )) else {
                continue;
            };
            update_stream_state_change(track, &allocation, &mut update);

            // STREAM-ALLOCATOR-TODO: optimistic allocation before bitrate is available will return 0. How to account for that?
            if !self.config.disable_estimation_unmanaged_tracks {
                available_channel_capacity =
                    available_channel_capacity.wrapping_sub(allocation.bandwidth_requested);
            }
        }

        available_channel_capacity = available_channel_capacity.max(0);
        if available_channel_capacity == 0 && self.allow_pause {
            // nothing left for managed tracks, pause them all
            for idx in 0..self.video_tracks.len() {
                if self.video_tracks.get(idx).is_some_and(Track::is_managed) {
                    self.pause(engine, idx, &mut update);
                }
            }
        } else {
            let mut sorted = self.get_sorted_video_tracks();
            sorted.retain(|&idx| {
                self.video_tracks.get(idx).is_some_and(|track| {
                    self.counters
                        .check(track.provisional_allocate_prepare(engine))
                        .is_some()
                })
            });

            for layer in layers_from_lowest() {
                // a track that fails is out for the rest of the pass (D-6)
                sorted.retain(|&idx| {
                    let Some(track) = self.video_tracks.get(idx) else {
                        return false;
                    };
                    let Some((_, used_channel_capacity)) =
                        self.counters.check(track.provisional_allocate(
                            engine,
                            available_channel_capacity,
                            layer,
                            self.allow_pause,
                            FLAG_ALLOW_OVERSHOOT_WHILE_DEFICIENT,
                        ))
                    else {
                        return false;
                    };
                    available_channel_capacity = available_channel_capacity
                        .wrapping_sub(used_channel_capacity)
                        .max(0);
                    true
                });
            }

            for idx in sorted {
                self.commit(engine, idx, &mut update);
            }
        }

        self.maybe_send_update(update);

        self.adjust_state(engine, now);
    }

    // streamallocator.go:1237-1255. The answer of the listener is only logged
    pub(super) fn maybe_send_update(&mut self, update: StreamStateUpdate) {
        if update.is_empty() {
            return;
        }

        self.output.stream_state_updates.push(update);
    }

    // streamallocator.go:1257-1277
    fn get_available_channel_capacity(&self, allow_override: bool) -> i64 {
        if allow_override && self.overridden_channel_capacity > 0 {
            return self.overridden_channel_capacity;
        }

        self.committed_channel_capacity
            .max(self.config.min_channel_capacity)
    }

    // streamallocator.go:1279-1286
    pub(super) fn get_expected_bandwidth_usage(&mut self, engine: &mut dyn EngineAccess) -> i64 {
        self.sum_bandwidth_requested(engine, None)
    }

    // streamallocator.go:1279-1298. Go's filter is a list, which always has the one track
    fn sum_bandwidth_requested(
        &mut self,
        engine: &mut dyn EngineAccess,
        without: Option<usize>,
    ) -> i64 {
        let mut expected: i64 = 0;
        for (idx, track) in self.video_tracks.iter().enumerate() {
            if Some(idx) == without {
                continue;
            }
            if let Some(requested) = self.counters.check(track.bandwidth_requested(engine)) {
                expected = expected.wrapping_add(requested);
            }
        }

        expected
    }

    // streamallocator.go:1300-1302
    fn get_available_headroom(
        &mut self,
        engine: &mut dyn EngineAccess,
        allow_override: bool,
    ) -> i64 {
        self.get_available_channel_capacity(allow_override)
            .wrapping_sub(self.get_expected_bandwidth_usage(engine))
    }

    // streamallocator.go:1304-1306
    fn get_available_headroom_without_track(
        &mut self,
        engine: &mut dyn EngineAccess,
        allow_override: bool,
        without: usize,
    ) -> i64 {
        self.get_available_channel_capacity(allow_override)
            .wrapping_sub(self.sum_bandwidth_requested(engine, Some(without)))
    }

    // streamallocator.go:1308-1318
    pub(super) fn get_nack_delta(&mut self, engine: &mut dyn EngineAccess) -> (u32, u32) {
        let mut agg_packet_delta: u32 = 0;
        let mut agg_repeated_nack_delta: u32 = 0;
        for track in &mut self.video_tracks {
            let (packet_delta, nack_delta) = track.get_nack_delta(engine);
            agg_packet_delta = agg_packet_delta.wrapping_add(packet_delta);
            agg_repeated_nack_delta = agg_repeated_nack_delta.wrapping_add(nack_delta);
        }

        (agg_packet_delta, agg_repeated_nack_delta)
    }

    // The three lists below hold places in `video_tracks`. Go looks at the distance again at every
    // comparison, here it is taken once before the sort: nothing changes it meanwhile.

    // streamallocator.go:1391-1404
    fn get_sorted_video_tracks(&self) -> Vec<usize> {
        let mut sorted: Vec<(usize, &Track)> = self
            .video_tracks
            .iter()
            .enumerate()
            .filter(|(_, track)| track.is_managed())
            .collect();

        // stable, ties stay in the order of adding (D-2)
        sorted.sort_by(|(_, a), (_, b)| a.by_priority_and_max_layer(b));

        sorted.into_iter().map(|(idx, _)| idx).collect()
    }

    // streamallocator.go:1406-1419
    fn get_min_distance_sorted_video_tracks(
        &mut self,
        engine: &mut dyn EngineAccess,
        exclude: usize,
    ) -> Vec<usize> {
        let mut sorted: Vec<(usize, &Track, f64)> = Vec::new();
        for (idx, track) in self.video_tracks.iter().enumerate() {
            if !track.is_managed() || idx == exclude {
                continue;
            }

            if let Some(distance) = self.counters.check(track.distance_to_desired(engine)) {
                sorted.push((idx, track, distance));
            }
        }

        // stable, ties stay in the order of adding (D-2)
        sorted.sort_by(|(_, a, distance_a), (_, b, distance_b)| {
            a.by_min_distance(*distance_a, b, *distance_b)
        });

        sorted.into_iter().map(|(idx, _, _)| idx).collect()
    }

    // streamallocator.go:1421-1434
    pub(super) fn get_max_distance_sorted_deficient_video_tracks(
        &mut self,
        engine: &mut dyn EngineAccess,
    ) -> Vec<usize> {
        let mut sorted: Vec<(usize, &Track, f64)> = Vec::new();
        for (idx, track) in self.video_tracks.iter().enumerate() {
            if !track.is_managed() || self.counters.check(track.is_deficient(engine)) != Some(true)
            {
                continue;
            }

            if let Some(distance) = self.counters.check(track.distance_to_desired(engine)) {
                sorted.push((idx, track, distance));
            }
        }

        // stable, ties stay in the order of adding (D-2)
        sorted.sort_by(|(_, a, distance_a), (_, b, distance_b)| {
            a.by_max_distance(*distance_a, b, *distance_b)
        });

        sorted.into_iter().map(|(idx, _, _)| idx).collect()
    }
}

// ------------------------------------------------

// streamallocator.go:1445-1464
/// As in Go, `FeedDry` and a running track change nothing: only the forwarder says that a track
/// became active.
pub(super) fn update_stream_state_change(
    track: &mut Track,
    allocation: &VideoAllocation,
    update: &mut StreamStateUpdate,
) {
    let stream_state = match allocation.pause_reason {
        VideoPauseReason::Muted | VideoPauseReason::PubMuted => StreamState::Inactive,
        VideoPauseReason::Bandwidth => StreamState::Paused,
        VideoPauseReason::None | VideoPauseReason::FeedDry => return,
    };

    if track.set_stream_state(stream_state) {
        update.handle_streaming_change(track, stream_state);
    }
}

// streamallocator.go:1466-1468
pub(super) fn is_holdable_congestion_state(bwe_congestion_state: CongestionState) -> bool {
    bwe_congestion_state == CongestionState::EarlyWarning
}

// streamallocator.go:1470-1472
pub(super) fn is_deficient_congestion_state(bwe_congestion_state: CongestionState) -> bool {
    bwe_congestion_state == CongestionState::Congested
}
