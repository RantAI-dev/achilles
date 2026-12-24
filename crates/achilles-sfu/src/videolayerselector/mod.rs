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

// Rust port of pkg/sfu/videolayerselector/videolayerselector.go at LiveKit v1.14.1 (8a74bad9).
// Changed: translated to Rust; differences D-9 (no dependency descriptor bytes in the result).
// Go's interface is an enum here, and Go's logger is not ported (D-7).

//! Port of `pkg/sfu/videolayerselector`: which packets of which layer are forwarded. Left out:
//! `ddforwarder.go`, `dependencydescriptor.go`, `decodetarget.go`, `framechain.go`,
//! `framenumberwrapper.go`, `selectordecisioncache.go`, `vp9.go` (SVC and the dependency descriptor).

mod base;
mod null;
#[cfg(test)]
mod selector_tests;
mod simulcast;
#[cfg(test)]
mod simulcast_tests;
pub mod temporallayerselector;

pub use base::{Base, BaseDebugState, BoxedTemporalLayerSelector};
pub use null::Null;
pub use simulcast::Simulcast;

use crate::buffer::VideoLayer;
use crate::packet::PacketInfo;

// videolayerselector.go:26-38
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct VideoLayerSelectorResult {
    pub is_selected: bool,
    pub is_relevant: bool,
    pub is_switching: bool,
    pub is_resuming: bool,
    pub rtp_marker: bool,
}

// videolayerselector.go:57-91, VideoLayerSelector. getLogger is not ported.
#[derive(Debug)]
pub enum VideoLayerSelector {
    Simulcast(Simulcast),
    Null(Null),
}

impl VideoLayerSelector {
    // videolayerselector.go:58, getBase
    #[must_use]
    pub fn get_base(&self) -> &Base {
        match self {
            Self::Simulcast(simulcast) => simulcast,
            Self::Null(null) => null,
        }
    }

    pub fn get_base_mut(&mut self) -> &mut Base {
        match self {
            Self::Simulcast(simulcast) => simulcast,
            Self::Null(null) => null,
        }
    }

    #[must_use]
    pub fn is_overshoot_okay(&self) -> bool {
        match self {
            Self::Simulcast(simulcast) => simulcast.is_overshoot_okay(),
            Self::Null(null) => null.is_overshoot_okay(),
        }
    }

    pub fn set_temporal_layer_selector(&mut self, tls: Option<BoxedTemporalLayerSelector>) {
        self.get_base_mut().set_temporal_layer_selector(tls);
    }

    pub fn set_enable_start_at_desired_quality(&mut self, enable: bool) {
        self.get_base_mut()
            .set_enable_start_at_desired_quality(enable);
    }

    pub fn set_max(&mut self, max_layer: VideoLayer) {
        self.get_base_mut().set_max(max_layer);
    }

    pub fn set_max_spatial(&mut self, layer: i32) {
        self.get_base_mut().set_max_spatial(layer);
    }

    pub fn set_max_temporal(&mut self, layer: i32) {
        self.get_base_mut().set_max_temporal(layer);
    }

    #[must_use]
    pub fn get_max(&self) -> VideoLayer {
        self.get_base().get_max()
    }

    pub fn set_target(&mut self, target_layer: VideoLayer) {
        self.get_base_mut().set_target(target_layer);
    }

    #[must_use]
    pub fn get_target(&self) -> VideoLayer {
        self.get_base().get_target()
    }

    pub fn set_request_spatial(&mut self, layer: i32) {
        self.get_base_mut().set_request_spatial(layer);
    }

    #[must_use]
    pub fn get_request_spatial(&self) -> i32 {
        self.get_base().get_request_spatial()
    }

    /// Returns whether the current layer is the requested one, and the requested layer.
    #[must_use]
    pub fn check_sync(&self) -> (bool, i32) {
        self.get_base().check_sync()
    }

    pub fn set_max_seen(&mut self, max_seen_layer: VideoLayer) {
        self.get_base_mut().set_max_seen(max_seen_layer);
    }

    pub fn set_max_seen_spatial(&mut self, layer: i32) {
        self.get_base_mut().set_max_seen_spatial(layer);
    }

    pub fn set_max_seen_temporal(&mut self, layer: i32) {
        self.get_base_mut().set_max_seen_temporal(layer);
    }

    #[must_use]
    pub fn get_max_seen(&self) -> VideoLayer {
        self.get_base().get_max_seen()
    }

    pub fn set_current(&mut self, current_layer: VideoLayer) {
        self.get_base_mut().set_current(current_layer);
    }

    #[must_use]
    pub fn get_current(&self) -> VideoLayer {
        self.get_base().get_current()
    }

    pub fn select(&mut self, ext_pkt: &PacketInfo<'_>, layer: i32) -> VideoLayerSelectorResult {
        match self {
            Self::Simulcast(simulcast) => simulcast.select(ext_pkt, layer),
            Self::Null(null) => null.select(ext_pkt, layer),
        }
    }

    pub fn select_temporal(&mut self, ext_pkt: &PacketInfo<'_>) -> i32 {
        self.get_base_mut().select_temporal(ext_pkt)
    }

    pub fn rollback(&mut self) {
        self.get_base_mut().rollback();
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> BaseDebugState {
        self.get_base().debug_state()
    }
}
