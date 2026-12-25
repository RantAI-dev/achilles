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

// Rust port of pkg/sfu/videolayerselector/simulcast.go at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences: nothing is logged, and VP8 only, so no conversion from the VP9
// and dependency descriptor selectors.

use std::ops::{Deref, DerefMut};

use super::{Base, Null, VideoLayerSelector, VideoLayerSelectorResult};
use crate::packet::PacketInfo;

// simulcast.go:22-24
/// Methods it does not define itself are [`Base`]'s, as with Go's embedded struct.
#[derive(Debug, Default)]
pub struct Simulcast {
    base: Base,
}

impl Deref for Simulcast {
    type Target = Base;

    fn deref(&self) -> &Base {
        &self.base
    }
}

impl DerefMut for Simulcast {
    fn deref_mut(&mut self) -> &mut Base {
        &mut self.base
    }
}

impl Simulcast {
    // simulcast.go:26-30, NewSimulcast
    #[must_use]
    pub fn new() -> Self {
        Self { base: Base::new() }
    }

    // simulcast.go:32-57, NewSimulcastFromOther
    /// Takes over the whole state of the other selector.
    #[must_use]
    pub fn from_other(vls: VideoLayerSelector) -> Self {
        match vls {
            VideoLayerSelector::Null(Null { base }) => Self { base },
            VideoLayerSelector::Simulcast(Self { base }) => Self { base },
        }
    }

    // simulcast.go:59-61, IsOvershootOkay
    #[must_use]
    pub fn is_overshoot_okay(&self) -> bool {
        true
    }

    // simulcast.go:63-161, Select
    pub fn select(&mut self, ext_pkt: &PacketInfo<'_>, layer: i32) -> VideoLayerSelectorResult {
        let s = &mut self.base;
        let mut result = VideoLayerSelectorResult::default();
        let populate_switches = |result: &mut VideoLayerSelectorResult, is_active: bool| {
            result.is_switching = true;

            if !is_active {
                result.is_resuming = true;
            }
        };

        if s.current_layer.spatial != s.target_layer.spatial {
            let mut current_layer = s.current_layer;

            // Two things to check when not locked to target
            //   1. Opportunistic layer upgrade - needs a key frame
            //   2. Need to downgrade - needs a key frame
            let is_active = s.current_layer.is_valid();
            let mut found = false;
            if ext_pkt.is_key_frame {
                if s.enable_start_at_desired_quality && !is_active {
                    // Initial acquisition: latch directly onto the target layer instead of
                    // opportunistically latching onto the first key frame of any lower layer that
                    // happens to arrive first. This avoids a visible low-quality -> high-quality ramp
                    // (e.g. briefly decoding layer 0 before settling on a requested layer 2) for a
                    // subscriber that requested the higher layer.
                    //
                    // The target is chosen by the allocator: during the initial-acquisition grace it
                    // points at the requested layer (so we wait for it); if that layer never shows
                    // up the grace expires and the allocator drops the target to the highest layer
                    // actually seen, so we always end up latching onto a layer that is flowing.
                    if layer == s.target_layer.spatial {
                        found = true;
                    }
                } else {
                    // default: opportunistically latch on to / step towards the target layer
                    if layer > s.current_layer.spatial && layer <= s.target_layer.spatial {
                        // upgrading layer
                        found = true;
                    }

                    if layer < s.current_layer.spatial && layer >= s.target_layer.spatial {
                        // downgrading layer
                        found = true;
                    }
                }

                if found {
                    current_layer.spatial = layer;
                    current_layer.temporal = ext_pkt.temporal;
                }
            }

            if found {
                s.previous_layer = s.current_layer;
                s.current_layer = current_layer;

                s.previous_target_layer = s.target_layer;
                if s.current_layer.spatial >= s.get_max().spatial
                    || s.current_layer.spatial == s.get_max_seen().spatial
                {
                    s.target_layer.spatial = s.current_layer.spatial;
                }

                populate_switches(&mut result, is_active);
            }
        }

        // if locked to higher than max layer due to overshoot, check if it can be dialed back
        if s.current_layer.spatial > s.get_max().spatial
            && layer <= s.get_max().spatial
            && ext_pkt.is_key_frame
        {
            s.previous_layer = s.current_layer;
            s.current_layer.spatial = layer;

            s.previous_target_layer = s.target_layer;
            if s.current_layer.spatial >= s.get_max().spatial
                || s.current_layer.spatial == s.get_max_seen().spatial
            {
                s.target_layer.spatial = layer;
            }

            // adjusting overshoot
            populate_switches(&mut result, true);
        }

        result.rtp_marker = ext_pkt.marker;
        result.is_selected = layer == s.current_layer.spatial;
        result.is_relevant = false;
        result
    }
}
