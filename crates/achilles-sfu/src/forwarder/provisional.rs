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

// Rust port of pkg/sfu/forwarder.go:1123-1507 at LiveKit v1.14.1 (8a74bad9). Changed: translated
// to Rust; differences: an error where Go panics, also for a call before the first prepare.

use super::distance::{
    bitrate_at, get_bandwidth_needed, get_distance_to_desired, get_optimal_bandwidth_needed,
};
use super::{
    ForwardError, Forwarder, TRANSITION_COST_SPATIAL, VideoAllocation, VideoAllocationProvisional,
    VideoPauseReason, VideoTransition,
};
use crate::bitrates::Bitrates;
use crate::buffer::{
    DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER, INVALID_LAYER_SPATIAL,
    INVALID_LAYER_TEMPORAL, VideoLayer,
};

/// What the transitions return: the transition, and the available layers and bitrates it was
/// chosen from.
type TransitionResult = Result<(VideoTransition, Vec<i32>, Bitrates), ForwardError>;

impl Forwarder {
    // forwarder.go:1123-1145
    pub fn provisional_allocate_prepare(&mut self, available_layers: &[i32], bitrates: &Bitrates) {
        // keeps the memory of the last list, as Go does
        let mut layers = self
            .provisional
            .take()
            .map(|p| p.available_layers)
            .unwrap_or_default();
        layers.clear();
        layers.extend_from_slice(available_layers);

        self.provisional = Some(VideoAllocationProvisional {
            allocated_layer: INVALID_LAYER,
            muted: self.muted,
            pub_muted: self.pub_muted,
            max_seen_layer: self.vls.get_max_seen(),
            bitrates: *bitrates,
            max_layer: self.vls.get_max(),
            current_layer: self.vls.get_current(),
            available_layers: layers,
        });
    }

    // forwarder.go:1147-1152
    pub fn provisional_allocate_reset(&mut self) -> Result<(), ForwardError> {
        let p = self.provisional.as_mut().ok_or(ForwardError::Invalid)?;
        p.allocated_layer = INVALID_LAYER;
        Ok(())
    }

    // forwarder.go:1154-1196
    /// Returns whether the layer was taken, and the bits per second it adds.
    pub fn provisional_allocate(
        &mut self,
        available_channel_capacity: i64,
        layer: VideoLayer,
        allow_pause: bool,
        allow_overshoot: bool,
    ) -> Result<(bool, i64), ForwardError> {
        let p = self.provisional.as_mut().ok_or(ForwardError::Invalid)?;

        if p.muted
            || p.pub_muted
            || p.max_seen_layer.spatial == INVALID_LAYER_SPATIAL
            || !p.max_layer.is_valid()
            || ((!allow_overshoot || !self.vls.is_overshoot_okay())
                && layer.greater_than(p.max_layer))
        {
            return Ok((false, 0));
        }

        let required_bitrate = bitrate_at(&p.bitrates, layer.spatial, layer.temporal)?;
        if required_bitrate == 0 {
            return Ok((false, 0));
        }

        let mut already_allocated_bitrate = 0;
        if p.allocated_layer.is_valid() {
            already_allocated_bitrate = bitrate_at(
                &p.bitrates,
                p.allocated_layer.spatial,
                p.allocated_layer.temporal,
            )?;
        }

        // a layer under maximum fits, take it
        if !layer.greater_than(p.max_layer)
            && required_bitrate
                <= available_channel_capacity.wrapping_add(already_allocated_bitrate)
        {
            p.allocated_layer = layer;
            return Ok((
                true,
                required_bitrate.wrapping_sub(already_allocated_bitrate),
            ));
        }

        //
        // Given layer does not fit.
        //
        // Could be one of
        //  1. a layer below maximum that does not fit
        //  2. a layer above maximum which may or may not fit, but overshoot is allowed.
        // In any of those cases, take the lowest possible layer if pause is not allowed
        //
        if !allow_pause && (!p.allocated_layer.is_valid() || !layer.greater_than(p.allocated_layer))
        {
            p.allocated_layer = layer;
            return Ok((
                true,
                required_bitrate.wrapping_sub(already_allocated_bitrate),
            ));
        }

        Ok((false, 0))
    }

    // forwarder.go:1198-1331
    pub fn provisional_allocate_get_cooperative_transition(
        &mut self,
        allow_overshoot: bool,
    ) -> TransitionResult {
        //
        // This is called when a track needs a change (could be mute/unmute, subscribed layers changed, published layers changed)
        // when channel is congested.
        //
        // The goal is to provide a co-operative transition. Co-operative stream allocation aims to keep all the streams active
        // as much as possible.
        //
        // When channel is congested, effecting a transition which will consume more bits will lead to more congestion.
        // So, this routine does the following
        //   1. When muting, it is not going to increase consumption.
        //   2. If the stream is currently active and the transition needs more bits (higher layers = more bits), do not make the up move.
        //      The higher layer requirement could be due to a new published layer becoming available or subscribed layers changing.
        //   3. If the new target layers are lower than current target, take the move down and save bits.
        //   4. If not currently streaming, find the minimum layers that can unpause the stream.
        //
        // To summarize, co-operative streaming means
        //   - Try to keep tracks streaming, i.e. no pauses at the expense of some streams not being at optimal layers
        //   - Do not make an upgrade as it could affect other tracks
        //
        let p = self.provisional.as_mut().ok_or(ForwardError::Invalid)?;
        let last_bandwidth_requested = self.last_allocation.bandwidth_requested;

        // The allocated layer is set only once nothing can fail any more.
        let finish = |p: &mut VideoAllocationProvisional, transition: VideoTransition| {
            p.allocated_layer = transition.to;
            Ok((transition, p.available_layers.clone(), p.bitrates))
        };

        let existing_target_layer = self.vls.get_target();
        if p.muted || p.pub_muted {
            let bandwidth_delta =
                get_bandwidth_needed(&p.bitrates, existing_target_layer, last_bandwidth_requested)?
                    .wrapping_neg();
            return finish(
                p,
                VideoTransition {
                    from: existing_target_layer,
                    to: INVALID_LAYER,
                    bandwidth_delta,
                },
            );
        }

        // check if we should preserve current target
        if existing_target_layer.is_valid() {
            // what is the highest that is available
            let mut maximal_layer = INVALID_LAYER;
            let mut maximal_bandwidth_required = 0;
            for s in (0..=p.max_layer.spatial).rev() {
                for t in (0..=p.max_layer.temporal).rev() {
                    let bitrate = bitrate_at(&p.bitrates, s, t)?;
                    if bitrate != 0 {
                        maximal_layer = VideoLayer {
                            spatial: s,
                            temporal: t,
                        };
                        maximal_bandwidth_required = bitrate;
                        break;
                    }
                }

                if maximal_bandwidth_required != 0 {
                    break;
                }
            }

            if maximal_layer.is_valid() {
                if !existing_target_layer.greater_than(maximal_layer)
                    && bitrate_at(
                        &p.bitrates,
                        existing_target_layer.spatial,
                        existing_target_layer.temporal,
                    )? != 0
                {
                    // currently streaming and maybe wanting an upgrade (existingTargetLayer <= maximalLayer),
                    // just preserve current target in the cooperative scheme of things
                    return finish(
                        p,
                        VideoTransition {
                            from: existing_target_layer,
                            to: existing_target_layer,
                            bandwidth_delta: 0,
                        },
                    );
                }

                if existing_target_layer.greater_than(maximal_layer) {
                    // maximalLayer < existingTargetLayer, make the down move
                    let bandwidth_delta =
                        maximal_bandwidth_required.wrapping_sub(get_bandwidth_needed(
                            &p.bitrates,
                            existing_target_layer,
                            last_bandwidth_requested,
                        )?);
                    return finish(
                        p,
                        VideoTransition {
                            from: existing_target_layer,
                            to: maximal_layer,
                            bandwidth_delta,
                        },
                    );
                }
            }
        }

        let bitrates = p.bitrates;
        let find_next_layer = |min_spatial: i32,
                               max_spatial: i32,
                               min_temporal: i32,
                               max_temporal: i32|
         -> Result<(VideoLayer, i64), ForwardError> {
            for s in min_spatial..=max_spatial {
                for t in min_temporal..=max_temporal {
                    let bw = bitrate_at(&bitrates, s, t)?;
                    if bw != 0 {
                        let layers = VideoLayer {
                            spatial: s,
                            temporal: t,
                        };
                        return Ok((layers, bw));
                    }
                }
            }

            Ok((INVALID_LAYER, 0))
        };

        let mut target_layer = INVALID_LAYER;
        let mut bandwidth_required = 0;
        if !existing_target_layer.is_valid() {
            // currently not streaming, find minimal
            // NOTE: a layer in feed could have paused and there could be other options than going back to minimal,
            // but the cooperative scheme knocks things back to minimal
            (target_layer, bandwidth_required) =
                find_next_layer(0, p.max_layer.spatial, 0, p.max_layer.temporal)?;

            // could not find a minimal layer, overshoot if allowed
            if bandwidth_required == 0
                && p.max_layer.is_valid()
                && allow_overshoot
                && self.vls.is_overshoot_okay()
            {
                (target_layer, bandwidth_required) = find_next_layer(
                    p.max_layer.spatial.wrapping_add(1),
                    DEFAULT_MAX_LAYER_SPATIAL,
                    0,
                    DEFAULT_MAX_LAYER_TEMPORAL,
                )?;
            }
        }

        // if nothing available, just leave target at current to enable opportunistic forwarding in case current resumes
        if !target_layer.is_valid() {
            target_layer = p.current_layer;
            if target_layer.is_valid() {
                bandwidth_required =
                    bitrate_at(&p.bitrates, target_layer.spatial, target_layer.temporal)?;
            }
        }

        let bandwidth_delta = bandwidth_required.wrapping_sub(get_bandwidth_needed(
            &p.bitrates,
            existing_target_layer,
            last_bandwidth_requested,
        )?);
        finish(
            p,
            VideoTransition {
                from: existing_target_layer,
                to: target_layer,
                bandwidth_delta,
            },
        )
    }

    // forwarder.go:1333-1427
    pub fn provisional_allocate_get_best_weighted_transition(&mut self) -> TransitionResult {
        //
        // This is called when a track needs a change (could be mute/unmute, subscribed layers changed, published layers changed)
        // when channel is congested. This is called on tracks other than the one needing the change. When the track
        // needing the change requires bits, this is called to check if this track can contribute some bits to the pool.
        //
        // The goal is to keep all tracks streaming as much as possible. So, the track that needs a change needs bandwidth to be unpaused.
        //
        // This tries to figure out how much this track can contribute back to the pool to enable the track that needs to be unpaused.
        //   1. Track muted OR feed dry - can contribute everything back in case it was using bandwidth.
        //   2. Look at all possible down transitions from current target and find the best offer.
        //      Best offer is calculated as bandwidth saved moving to a down layer divided by cost.
        //      Cost has two components
        //        a. Transition cost: Spatial layer switch is expensive due to key frame requirement, but temporal layer switch is free.
        //        b. Quality cost: The farther away from desired layers, the higher the quality cost.
        //
        let p = self.provisional.as_mut().ok_or(ForwardError::Invalid)?;

        let target_layer = self.vls.get_target();
        // every path of Go computes this from the same values
        let existing_bandwidth_needed = |p: &VideoAllocationProvisional| {
            get_bandwidth_needed(
                &p.bitrates,
                target_layer,
                self.last_allocation.bandwidth_requested,
            )
        };
        if p.muted || p.pub_muted {
            let bandwidth_delta = existing_bandwidth_needed(p)?.wrapping_neg();
            p.allocated_layer = INVALID_LAYER;
            return Ok((
                VideoTransition {
                    from: target_layer,
                    to: p.allocated_layer,
                    bandwidth_delta,
                },
                p.available_layers.clone(),
                p.bitrates,
            ));
        }

        let mut max_reachable_layer_temporal = INVALID_LAYER_TEMPORAL;
        for t in (0..=p.max_layer.temporal).rev() {
            for s in (0..=p.max_layer.spatial).rev() {
                if bitrate_at(&p.bitrates, s, t)? != 0 {
                    max_reachable_layer_temporal = t;
                    break;
                }
            }
            if max_reachable_layer_temporal != INVALID_LAYER_TEMPORAL {
                break;
            }
        }

        if max_reachable_layer_temporal == INVALID_LAYER_TEMPORAL {
            // feed has gone dry, just leave target at current to enable opportunistic forwarding in case current resumes.
            // Note that this is giving back bits and opportunistic forwarding resuming might trigger congestion again,
            // but that should be handled by stream allocator.
            let bandwidth_delta = existing_bandwidth_needed(p)?.wrapping_neg();
            p.allocated_layer = p.current_layer;
            return Ok((
                VideoTransition {
                    from: target_layer,
                    to: p.allocated_layer,
                    bandwidth_delta,
                },
                p.available_layers.clone(),
                p.bitrates,
            ));
        }

        // starting from minimum to target, find transition which gives the best
        // transition taking into account bits saved vs cost of such a transition
        let existing_bandwidth_needed = existing_bandwidth_needed(p)?;
        let mut best_layer = INVALID_LAYER;
        let mut best_bandwidth_delta = 0;
        let mut best_value = 0f32;
        for s in 0..=target_layer.spatial {
            for t in 0..=target_layer.temporal {
                if s == target_layer.spatial && t == target_layer.temporal {
                    break;
                }

                let bandwidth_delta = existing_bandwidth_needed
                    .wrapping_sub(bitrate_at(&p.bitrates, s, t)?)
                    .max(0);

                let mut transition_cost = 0;
                // SVC-TODO: SVC will need a different cost transition
                if target_layer.spatial != s {
                    transition_cost = TRANSITION_COST_SPATIAL;
                }

                let quality_cost = max_reachable_layer_temporal
                    .wrapping_add(1)
                    .wrapping_mul(target_layer.spatial.wrapping_sub(s))
                    .wrapping_add(target_layer.temporal.wrapping_sub(t));

                let mut value = 0f32;
                let cost = transition_cost.wrapping_add(quality_cost);
                if cost != 0 {
                    // both conversions round to the nearest f32, ties to even, as Go's do
                    value = bandwidth_delta as f32 / cost as f32;
                }
                if value > best_value
                    || (value == best_value && bandwidth_delta > best_bandwidth_delta)
                {
                    best_value = value;
                    best_bandwidth_delta = bandwidth_delta;
                    best_layer = VideoLayer {
                        spatial: s,
                        temporal: t,
                    };
                }
            }
        }

        p.allocated_layer = best_layer;
        Ok((
            VideoTransition {
                from: target_layer,
                to: best_layer,
                bandwidth_delta: best_bandwidth_delta.wrapping_neg(),
            },
            p.available_layers.clone(),
            p.bitrates,
        ))
    }

    // forwarder.go:1429-1507
    pub fn provisional_allocate_commit(&mut self) -> Result<VideoAllocation, ForwardError> {
        let p = self.provisional.as_mut().ok_or(ForwardError::Invalid)?;

        let optimal_bandwidth_needed = get_optimal_bandwidth_needed(
            p.muted,
            p.pub_muted,
            p.max_seen_layer.spatial,
            &p.bitrates,
            p.max_layer,
        )?;
        // Go computes it again at each use from the same values
        let existing_bandwidth_needed = get_bandwidth_needed(
            &p.bitrates,
            self.vls.get_target(),
            self.last_allocation.bandwidth_requested,
        )?;
        let mut alloc = VideoAllocation {
            pause_reason: VideoPauseReason::None,
            is_deficient: false,
            bandwidth_requested: 0,
            bandwidth_delta: existing_bandwidth_needed.wrapping_neg(),
            bitrates: p.bitrates,
            bandwidth_needed: optimal_bandwidth_needed,
            target_layer: p.allocated_layer,
            request_layer_spatial: p.allocated_layer.spatial,
            max_layer: p.max_layer,
            distance_to_desired: get_distance_to_desired(
                p.muted,
                p.pub_muted,
                p.max_seen_layer,
                &p.available_layers,
                &p.bitrates,
                p.allocated_layer,
                p.max_layer,
            )?,
        };

        if p.muted {
            alloc.pause_reason = VideoPauseReason::Muted;
        } else if p.pub_muted {
            alloc.pause_reason = VideoPauseReason::PubMuted;
        } else if optimal_bandwidth_needed == 0 {
            if p.allocated_layer.is_valid() {
                // overshoot
                alloc.bandwidth_requested = bitrate_at(
                    &p.bitrates,
                    p.allocated_layer.spatial,
                    p.allocated_layer.temporal,
                )?;
                alloc.bandwidth_delta = alloc
                    .bandwidth_requested
                    .wrapping_sub(existing_bandwidth_needed);
            } else {
                alloc.pause_reason = VideoPauseReason::FeedDry;

                // leave target at current for opportunistic forwarding
                if p.current_layer.is_valid() && p.current_layer.spatial <= p.max_layer.spatial {
                    p.allocated_layer = p.current_layer;
                    alloc.target_layer = p.allocated_layer;
                    alloc.request_layer_spatial = alloc.target_layer.spatial;
                }
            }
        } else {
            if p.allocated_layer.is_valid() {
                alloc.bandwidth_requested = bitrate_at(
                    &p.bitrates,
                    p.allocated_layer.spatial,
                    p.allocated_layer.temporal,
                )?;
            }
            alloc.bandwidth_delta = alloc
                .bandwidth_requested
                .wrapping_sub(existing_bandwidth_needed);

            if p.allocated_layer.greater_than(p.max_layer)
                || alloc.bandwidth_requested >= optimal_bandwidth_needed
            {
                // could be greater than optimal if overshooting
                alloc.is_deficient = false;
            } else {
                alloc.is_deficient = true;
                if !p.allocated_layer.is_valid() {
                    alloc.pause_reason = VideoPauseReason::Bandwidth;
                }
            }
        }

        Ok(self.update_allocation(alloc))
    }
}
