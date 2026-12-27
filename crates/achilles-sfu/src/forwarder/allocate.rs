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

// Rust port of pkg/sfu/forwarder.go:907-1121 and 1509-1774 at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences: an error where Go panics, nothing is logged, the time is an
// argument, VP8 and Opus only.

use super::distance::{
    bitrate_at, get_bandwidth_needed, get_distance_to_desired, get_optimal_bandwidth_needed,
};
use super::{ForwardError, Forwarder, Kind, VideoAllocation, VideoPauseReason, VideoTransition};
use crate::bitrates::Bitrates;
use crate::buffer::{
    DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER, INVALID_LAYER_SPATIAL,
    INVALID_LAYER_TEMPORAL, VideoLayer,
};
use crate::packet::MonoNanos;

impl Forwarder {
    // forwarder.go:907-912
    pub fn bandwidth_requested(&self, brs: &Bitrates) -> Result<i64, ForwardError> {
        get_bandwidth_needed(
            brs,
            self.vls.get_target(),
            self.last_allocation.bandwidth_requested,
        )
    }

    // forwarder.go:914-927
    pub fn distance_to_desired(
        &self,
        available_layers: &[i32],
        brs: &Bitrates,
    ) -> Result<f64, ForwardError> {
        get_distance_to_desired(
            self.muted,
            self.pub_muted,
            self.vls.get_max_seen(),
            available_layers,
            brs,
            self.vls.get_target(),
            self.vls.get_max(),
        )
    }

    // forwarder.go:929-934
    pub fn get_optimal_bandwidth_needed(&self, brs: &Bitrates) -> Result<i64, ForwardError> {
        get_optimal_bandwidth_needed(
            self.muted,
            self.pub_muted,
            self.vls.get_max_seen().spatial,
            brs,
            self.vls.get_max(),
        )
    }

    // forwarder.go:936-1121
    pub fn allocate_optimal(
        &mut self,
        available_layers: &[i32],
        brs: &Bitrates,
        allow_overshoot: bool,
        hold: bool,
        now: MonoNanos,
    ) -> Result<VideoAllocation, ForwardError> {
        if self.kind == Kind::Audio {
            return Ok(self.last_allocation);
        }

        let max_layer = self.vls.get_max();
        let max_seen_layer = self.vls.get_max_seen();
        let current_layer = self.vls.get_current();
        let request_spatial = self.vls.get_request_spatial();
        let mut alloc = VideoAllocation {
            pause_reason: VideoPauseReason::None,
            bitrates: *brs,
            target_layer: INVALID_LAYER,
            request_layer_spatial: request_spatial,
            max_layer,
            ..VideoAllocation::default()
        };
        let optimal_bandwidth_needed = get_optimal_bandwidth_needed(
            self.muted,
            self.pub_muted,
            max_seen_layer.spatial,
            brs,
            max_layer,
        )?;
        if optimal_bandwidth_needed == 0 {
            alloc.pause_reason = VideoPauseReason::FeedDry;
        }
        alloc.bandwidth_needed = optimal_bandwidth_needed;

        // Go's closure getMaxTemporal, which reads nothing that changes
        let mut max_temporal = max_layer.temporal;
        if max_seen_layer.temporal != INVALID_LAYER_TEMPORAL
            && max_seen_layer.temporal < max_temporal
        {
            max_temporal = max_seen_layer.temporal;
        }

        if !max_layer.is_valid() || max_seen_layer.spatial == INVALID_LAYER_SPATIAL {
            // nothing to do when max layers are not valid OR max published layer is invalid
        } else if self.muted {
            alloc.pause_reason = VideoPauseReason::Muted;
        } else if self.pub_muted {
            alloc.pause_reason = VideoPauseReason::PubMuted;
        } else {
            // lots of different events could end up here
            //   1. Publisher side layer resuming/stopping
            //   2. Bitrate becoming available
            //   3. New max published spatial layer or max temporal layer seen
            //   4. Subscriber layer changes
            //
            // to handle all of the above
            //   1. Find highest that can be requested - takes into account available layers and overshoot.
            //      This should catch scenarios like layers resuming/stopping.
            //   2. If current is a valid layer, check against currently available layers and continue at current
            //      if possible. Else, choose the highest available layer as the next target.
            //   3. If current is not valid, set next target to be opportunistic.
            let max_layer_spatial_limit = max_layer.spatial.min(max_seen_layer.spatial);
            let mut highest_available_layer = INVALID_LAYER_SPATIAL;
            let mut lowest_available_layer = INVALID_LAYER_SPATIAL;
            let mut request_layer_spatial = INVALID_LAYER_SPATIAL;
            for &al in available_layers {
                if al > request_layer_spatial && al <= max_layer_spatial_limit {
                    request_layer_spatial = al;
                }
                if al > highest_available_layer {
                    highest_available_layer = al;
                }
                if lowest_available_layer == INVALID_LAYER_SPATIAL || al < lowest_available_layer {
                    lowest_available_layer = al;
                }
            }
            if request_layer_spatial == INVALID_LAYER_SPATIAL
                && highest_available_layer != INVALID_LAYER_SPATIAL
                && allow_overshoot
                && self.vls.is_overshoot_okay()
            {
                request_layer_spatial = highest_available_layer;
            }

            if current_layer.is_valid() {
                if (request_layer_spatial == request_spatial
                    && current_layer.spatial == request_spatial)
                    || request_layer_spatial == INVALID_LAYER_SPATIAL
                {
                    // 1. current is locked to desired, stay there
                    // OR
                    // 2. feed may be dry, let it continue at current layer if valid.
                    // covers the cases of
                    //   1. mis-detection of layer stop - can continue streaming
                    //   2. current layer resuming - can latch on when it starts
                    alloc.target_layer = VideoLayer {
                        spatial: current_layer.spatial,
                        temporal: max_temporal,
                    };
                } else {
                    // current layer has stopped, switch to lowest available if `hold`ing, else switch to highest available
                    alloc.target_layer = if hold {
                        // if `hold` is requested, may be set due to early warning congestion
                        // signal, in that case layers are not increased as increasing layers
                        // will result in more load on the channel
                        VideoLayer {
                            spatial: lowest_available_layer,
                            temporal: 0,
                        }
                    } else {
                        VideoLayer {
                            spatial: request_layer_spatial,
                            temporal: max_temporal,
                        }
                    };
                }
                alloc.request_layer_spatial = alloc.target_layer.spatial;
            } else if hold {
                // allocate minimal to make the stream active while `hold`ing.
                alloc.target_layer = if lowest_available_layer == INVALID_LAYER_SPATIAL {
                    VideoLayer {
                        spatial: 0,
                        temporal: 0,
                    }
                } else {
                    VideoLayer {
                        spatial: lowest_available_layer,
                        temporal: 0,
                    }
                };
                alloc.request_layer_spatial = alloc.target_layer.spatial;
            } else {
                // opportunistically latch on to anything
                let mut max_spatial = max_layer.spatial;
                if allow_overshoot
                    && self.vls.is_overshoot_okay()
                    && max_seen_layer.spatial > max_spatial
                {
                    max_spatial = max_seen_layer.spatial;
                }

                // We are acquiring the first layer, the requested layer has not been seen on the
                // wire yet, and the grace window is still open. While true, aim straight for the
                // requested layer instead of the highest seen so far, so acquisition does not ramp
                // up gradually as layers are detected (`maxSeen` climbs). See
                // initialLayerAcquisitionGrace. Go's closure also asks that current is not valid,
                // which holds in this branch.
                let in_acquire_grace =
                    max_seen_layer.spatial < max_spatial && self.within_acquire_grace_locked(now);
                let target_spatial = if in_acquire_grace {
                    max_spatial
                } else {
                    max_seen_layer.spatial.min(max_spatial)
                };

                alloc.target_layer = VideoLayer {
                    spatial: target_spatial,
                    temporal: max_temporal,
                };

                if in_acquire_grace {
                    // in the acquisition grace, request a key frame for the requested layer we
                    // are waiting for (above what has been seen so far)
                    alloc.request_layer_spatial = alloc.target_layer.spatial;
                } else if request_layer_spatial == INVALID_LAYER_SPATIAL {
                    alloc.request_layer_spatial = max_layer_spatial_limit;
                } else {
                    alloc.request_layer_spatial = request_layer_spatial;
                }
            }
        }

        if !alloc.target_layer.is_valid() {
            alloc.target_layer = INVALID_LAYER;
            alloc.request_layer_spatial = INVALID_LAYER_SPATIAL;
        }
        if alloc.target_layer.is_valid() {
            alloc.bandwidth_requested = get_optimal_bandwidth_needed(
                self.muted,
                self.pub_muted,
                max_seen_layer.spatial,
                brs,
                alloc.target_layer,
            )?;
        }
        alloc.bandwidth_delta = alloc.bandwidth_requested.wrapping_sub(get_bandwidth_needed(
            brs,
            self.vls.get_target(),
            self.last_allocation.bandwidth_requested,
        )?);
        alloc.distance_to_desired = get_distance_to_desired(
            self.muted,
            self.pub_muted,
            self.vls.get_max_seen(),
            available_layers,
            brs,
            alloc.target_layer,
            self.vls.get_max(),
        )?;

        Ok(self.update_allocation(alloc))
    }

    // forwarder.go:1509-1614
    pub fn allocate_next_higher(
        &mut self,
        available_channel_capacity: i64,
        available_layers: &[i32],
        brs: &Bitrates,
        allow_overshoot: bool,
    ) -> Result<(VideoAllocation, bool), ForwardError> {
        if self.kind == Kind::Audio {
            return Ok((self.last_allocation, false));
        }

        // if not deficient, nothing to do
        if !self.is_deficient_locked() {
            return Ok((self.last_allocation, false));
        }

        let max_layer = self.vls.get_max();
        let max_seen_layer = self.vls.get_max_seen();
        let optimal_bandwidth_needed = get_optimal_bandwidth_needed(
            self.muted,
            self.pub_muted,
            max_seen_layer.spatial,
            brs,
            max_layer,
        )?;

        let mut already_allocated = 0;
        let target_layer = self.vls.get_target();
        if target_layer.is_valid() {
            already_allocated = bitrate_at(brs, target_layer.spatial, target_layer.temporal)?;
        }

        let overshoot = allow_overshoot && self.vls.is_overshoot_okay();

        // `None` is Go's `done` being false
        let mut do_allocation = |min_spatial: i32,
                                 max_spatial: i32,
                                 min_temporal: i32,
                                 max_temporal: i32|
         -> Result<Option<(VideoAllocation, bool)>, ForwardError> {
            for s in min_spatial..=max_spatial {
                for t in min_temporal..=max_temporal {
                    let bandwidth_requested = bitrate_at(brs, s, t)?;
                    if bandwidth_requested == 0 {
                        continue;
                    }

                    let bandwidth_delta = bandwidth_requested.wrapping_sub(already_allocated);
                    if !overshoot && bandwidth_delta > available_channel_capacity {
                        // next higher available layer does not fit, return
                        return Ok(Some((self.last_allocation, false)));
                    }

                    let new_target_layer = VideoLayer {
                        spatial: s,
                        temporal: t,
                    };
                    let mut alloc = VideoAllocation {
                        pause_reason: VideoPauseReason::None,
                        is_deficient: true,
                        bandwidth_requested,
                        bandwidth_delta,
                        bandwidth_needed: optimal_bandwidth_needed,
                        bitrates: *brs,
                        target_layer: new_target_layer,
                        request_layer_spatial: new_target_layer.spatial,
                        max_layer,
                        distance_to_desired: get_distance_to_desired(
                            self.muted,
                            self.pub_muted,
                            max_seen_layer,
                            available_layers,
                            brs,
                            new_target_layer,
                            max_layer,
                        )?,
                    };
                    if new_target_layer.greater_than(max_layer)
                        || bandwidth_requested >= optimal_bandwidth_needed
                    {
                        alloc.is_deficient = false;
                    }

                    return Ok(Some((self.update_allocation(alloc), true)));
                }
            }

            Ok(None)
        };

        // try moving temporal layer up in currently streaming spatial layer
        if target_layer.is_valid()
            && let Some(done) = do_allocation(
                target_layer.spatial,
                target_layer.spatial,
                target_layer.temporal.wrapping_add(1),
                max_layer.temporal,
            )?
        {
            return Ok(done);
        }

        // try moving spatial layer up if temporal layer move up is not available
        if let Some(done) = do_allocation(
            target_layer.spatial.wrapping_add(1),
            max_layer.spatial,
            0,
            max_layer.temporal,
        )? {
            return Ok(done);
        }

        if overshoot
            && max_layer.is_valid()
            && let Some(done) = do_allocation(
                max_layer.spatial.wrapping_add(1),
                DEFAULT_MAX_LAYER_SPATIAL,
                0,
                DEFAULT_MAX_LAYER_TEMPORAL,
            )?
        {
            return Ok(done);
        }

        Ok((self.last_allocation, false))
    }

    // forwarder.go:1616-1703
    pub fn get_next_higher_transition(
        &self,
        brs: &Bitrates,
        allow_overshoot: bool,
    ) -> Result<(VideoTransition, bool), ForwardError> {
        if self.kind == Kind::Audio {
            return Ok((VideoTransition::default(), false));
        }

        // if not deficient, nothing to do
        if !self.is_deficient_locked() {
            return Ok((VideoTransition::default(), false));
        }

        // if targets are still pending, don't increase
        let target_layer = self.vls.get_target();
        if target_layer.is_valid() && target_layer != self.vls.get_current() {
            return Ok((VideoTransition::default(), false));
        }

        let mut already_allocated = 0;
        if target_layer.is_valid() {
            already_allocated = bitrate_at(brs, target_layer.spatial, target_layer.temporal)?;
        }

        // `None` is Go's `done` being false. Go's third result is true whenever `done` is.
        let find_next_higher = |min_spatial: i32,
                                max_spatial: i32,
                                min_temporal: i32,
                                max_temporal: i32|
         -> Result<Option<VideoTransition>, ForwardError> {
            for s in min_spatial..=max_spatial {
                for t in min_temporal..=max_temporal {
                    let bandwidth_requested = bitrate_at(brs, s, t)?;
                    // traverse till finding a layer requiring more bits.
                    // NOTE: it possible that higher temporal layer of lower spatial layer
                    //       could use more bits than lower temporal layer of higher spatial layer.
                    if bandwidth_requested == 0 || bandwidth_requested < already_allocated {
                        continue;
                    }

                    return Ok(Some(VideoTransition {
                        from: target_layer,
                        to: VideoLayer {
                            spatial: s,
                            temporal: t,
                        },
                        bandwidth_delta: bandwidth_requested.wrapping_sub(already_allocated),
                    }));
                }
            }

            Ok(None)
        };

        // try moving temporal layer up in currently streaming spatial layer
        let max_layer = self.vls.get_max();
        if target_layer.is_valid()
            && let Some(transition) = find_next_higher(
                target_layer.spatial,
                target_layer.spatial,
                target_layer.temporal.wrapping_add(1),
                max_layer.temporal,
            )?
        {
            return Ok((transition, true));
        }

        // try moving spatial layer up if temporal layer move up is not available
        if let Some(transition) = find_next_higher(
            target_layer.spatial.wrapping_add(1),
            max_layer.spatial,
            0,
            max_layer.temporal,
        )? {
            return Ok((transition, true));
        }

        if allow_overshoot
            && self.vls.is_overshoot_okay()
            && max_layer.is_valid()
            && let Some(transition) = find_next_higher(
                max_layer.spatial.wrapping_add(1),
                DEFAULT_MAX_LAYER_SPATIAL,
                0,
                DEFAULT_MAX_LAYER_TEMPORAL,
            )?
        {
            return Ok((transition, true));
        }

        Ok((VideoTransition::default(), false))
    }

    // forwarder.go:1705-1748
    pub fn pause(
        &mut self,
        available_layers: &[i32],
        brs: &Bitrates,
    ) -> Result<VideoAllocation, ForwardError> {
        let max_layer = self.vls.get_max();
        let max_seen_layer = self.vls.get_max_seen();
        let optimal_bandwidth_needed = get_optimal_bandwidth_needed(
            self.muted,
            self.pub_muted,
            max_seen_layer.spatial,
            brs,
            max_layer,
        )?;
        let mut alloc = VideoAllocation {
            bandwidth_requested: 0,
            bandwidth_delta: get_bandwidth_needed(
                brs,
                self.vls.get_target(),
                self.last_allocation.bandwidth_requested,
            )?
            .wrapping_neg(),
            bitrates: *brs,
            bandwidth_needed: optimal_bandwidth_needed,
            target_layer: INVALID_LAYER,
            request_layer_spatial: INVALID_LAYER_SPATIAL,
            max_layer,
            distance_to_desired: get_distance_to_desired(
                self.muted,
                self.pub_muted,
                max_seen_layer,
                available_layers,
                brs,
                INVALID_LAYER,
                max_layer,
            )?,
            ..VideoAllocation::default()
        };

        if self.muted {
            alloc.pause_reason = VideoPauseReason::Muted;
        } else if self.pub_muted {
            alloc.pause_reason = VideoPauseReason::PubMuted;
        } else if optimal_bandwidth_needed == 0 {
            alloc.pause_reason = VideoPauseReason::FeedDry;
        } else {
            // pausing due to lack of bandwidth
            alloc.is_deficient = true;
            alloc.pause_reason = VideoPauseReason::Bandwidth;
        }

        Ok(self.update_allocation(alloc))
    }

    // forwarder.go:1750-1774. Go first sets the target's temporal layer to 0 for H.264, a codec
    // this port does not have. The reason it takes is only logged.
    pub(super) fn update_allocation(&mut self, alloc: VideoAllocation) -> VideoAllocation {
        self.last_allocation = alloc;

        self.set_target_layer(alloc.target_layer, alloc.request_layer_spatial);
        if !self.vls.get_target().is_valid() {
            self.resync_locked();
        }

        self.last_allocation
    }
}
