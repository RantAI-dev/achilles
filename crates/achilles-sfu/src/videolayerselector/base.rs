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

// Rust port of pkg/sfu/videolayerselector/base.go at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences: nothing is logged.

use super::VideoLayerSelectorResult;
use super::temporallayerselector::TemporalLayerSelector;
use crate::buffer::{INVALID_LAYER, INVALID_LAYER_SPATIAL, VideoLayer};
use crate::packet::PacketInfo;

pub type BoxedTemporalLayerSelector = Box<dyn TemporalLayerSelector + Send + Sync>;

// base.go:23-42
#[derive(Debug)]
pub struct Base {
    tls: Option<BoxedTemporalLayerSelector>,

    max_layer: VideoLayer,
    max_seen_layer: VideoLayer,

    pub(super) target_layer: VideoLayer,
    pub(super) previous_target_layer: VideoLayer,

    request_spatial: i32,

    pub(super) current_layer: VideoLayer,
    pub(super) previous_layer: VideoLayer,

    // when set, on initial acquisition latch directly onto the target (requested) layer instead of
    // opportunistically latching onto the first lower-layer key frame that arrives (see Simulcast.Select)
    pub(super) enable_start_at_desired_quality: bool,
}

#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BaseDebugState {
    /// Which one is set, by the name the recorded cases use.
    pub temporal_layer_selector: Option<&'static str>,
    pub max_layer: VideoLayer,
    pub max_seen_layer: VideoLayer,
    pub target_layer: VideoLayer,
    pub previous_target_layer: VideoLayer,
    pub request_spatial: i32,
    pub current_layer: VideoLayer,
    pub previous_layer: VideoLayer,
    pub enable_start_at_desired_quality: bool,
}

impl Default for Base {
    fn default() -> Self {
        Self::new()
    }
}

impl Base {
    // base.go:44-55, NewBase
    #[must_use]
    pub fn new() -> Self {
        Self {
            tls: None,
            max_layer: INVALID_LAYER,
            max_seen_layer: INVALID_LAYER,
            target_layer: INVALID_LAYER, // start off with nothing, let streamallocator/opportunistic forwarder set the target
            previous_target_layer: INVALID_LAYER,
            request_spatial: INVALID_LAYER_SPATIAL,
            current_layer: INVALID_LAYER,
            previous_layer: INVALID_LAYER,
            enable_start_at_desired_quality: false,
        }
    }

    // base.go:65-67, IsOvershootOkay
    #[must_use]
    pub fn is_overshoot_okay(&self) -> bool {
        false
    }

    // base.go:69-71
    pub fn set_temporal_layer_selector(&mut self, tls: Option<BoxedTemporalLayerSelector>) {
        self.tls = tls;
    }

    // base.go:73-75
    pub fn set_enable_start_at_desired_quality(&mut self, enable: bool) {
        self.enable_start_at_desired_quality = enable;
    }

    // base.go:77-79
    pub fn set_max(&mut self, max_layer: VideoLayer) {
        self.max_layer = max_layer;
    }

    // base.go:81-83
    pub fn set_max_spatial(&mut self, layer: i32) {
        self.max_layer.spatial = layer;
    }

    // base.go:85-87
    pub fn set_max_temporal(&mut self, layer: i32) {
        self.max_layer.temporal = layer;
    }

    // base.go:89-91
    #[must_use]
    pub fn get_max(&self) -> VideoLayer {
        self.max_layer
    }

    // base.go:93-96
    pub fn set_target(&mut self, target_layer: VideoLayer) {
        self.previous_target_layer = target_layer;
        self.target_layer = target_layer;
    }

    // base.go:98-100
    #[must_use]
    pub fn get_target(&self) -> VideoLayer {
        self.target_layer
    }

    // base.go:102-104
    pub fn set_request_spatial(&mut self, layer: i32) {
        self.request_spatial = layer;
    }

    // base.go:106-108
    #[must_use]
    pub fn get_request_spatial(&self) -> i32 {
        self.request_spatial
    }

    // base.go:110-114, CheckSync
    /// Returns whether the current layer is the requested one, and the requested layer.
    #[must_use]
    pub fn check_sync(&self) -> (bool, i32) {
        let layer = self.get_request_spatial();
        (layer == self.get_current().spatial, layer)
    }

    // base.go:116-118
    pub fn set_max_seen(&mut self, max_seen_layer: VideoLayer) {
        self.max_seen_layer = max_seen_layer;
    }

    // base.go:120-122
    pub fn set_max_seen_spatial(&mut self, layer: i32) {
        self.max_seen_layer.spatial = layer;
    }

    // base.go:124-126
    pub fn set_max_seen_temporal(&mut self, layer: i32) {
        self.max_seen_layer.temporal = layer;
    }

    // base.go:128-130
    #[must_use]
    pub fn get_max_seen(&self) -> VideoLayer {
        self.max_seen_layer
    }

    // base.go:132-134
    pub fn set_current(&mut self, current_layer: VideoLayer) {
        self.current_layer = current_layer;
    }

    // base.go:136-138
    #[must_use]
    pub fn get_current(&self) -> VideoLayer {
        self.current_layer
    }

    // base.go:140-142, Select
    pub fn select(&mut self, _ext_pkt: &PacketInfo<'_>, _layer: i32) -> VideoLayerSelectorResult {
        VideoLayerSelectorResult::default()
    }

    // base.go:144-157, Rollback
    pub fn rollback(&mut self) {
        self.current_layer = self.previous_layer;
        self.target_layer = self.previous_target_layer;
    }

    // base.go:159-180, SelectTemporal
    pub fn select_temporal(&mut self, ext_pkt: &PacketInfo<'_>) -> i32 {
        if let Some(tls) = &self.tls {
            let (this, next) = tls.select(
                ext_pkt,
                self.current_layer.temporal,
                self.target_layer.temporal,
            );
            self.current_layer.temporal = next;
            return this;
        }

        self.current_layer.temporal
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> BaseDebugState {
        BaseDebugState {
            temporal_layer_selector: self.tls.as_ref().map(|tls| tls.debug_name()),
            max_layer: self.max_layer,
            max_seen_layer: self.max_seen_layer,
            target_layer: self.target_layer,
            previous_target_layer: self.previous_target_layer,
            request_spatial: self.request_spatial,
            current_layer: self.current_layer,
            previous_layer: self.previous_layer,
            enable_start_at_desired_quality: self.enable_start_at_desired_quality,
        }
    }
}
