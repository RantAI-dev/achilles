// Copyright 2026 LiveKit, Inc.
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

// Rust port of pkg/sfu/videolayerselector/simulcast_test.go at LiveKit v1.14.1 (8a74bad9).
// Changed: translated to Rust; differences none.

use super::Simulcast;
use crate::buffer::{INVALID_LAYER, VideoLayer};
use crate::packet::PacketInfo;

fn layer(spatial: i32, temporal: i32) -> VideoLayer {
    VideoLayer { spatial, temporal }
}

// simulcast_test.go:27-33
fn key_frame_on_layer(spatial: i32, temporal: i32) -> PacketInfo<'static> {
    PacketInfo {
        ext_sequence_number: 0,
        ext_timestamp: 0,
        ssrc: 0,
        payload_type: 0,
        marker: false,
        payload: &[],
        spatial,
        temporal,
        is_key_frame: true,
        vp8: None,
        is_out_of_order: false,
        arrival: 0,
    }
}

// On initial acquisition the selector must latch directly onto the target layer and ignore
// lower-layer key frames that arrive first, so a subscriber requesting the top layer does not
// briefly decode a lower layer (a visible quality ramp).
// simulcast_test.go:38-56
#[test]
fn test_simulcast_select_acquires_target_layer_directly() {
    let mut s = Simulcast::new();
    s.set_enable_start_at_desired_quality(true);
    s.set_max(layer(2, 2));
    s.set_max_seen(layer(2, 2));
    s.set_target(layer(2, 2));
    s.set_request_spatial(2);
    s.set_current(INVALID_LAYER);

    // lower-layer key frames arriving first must NOT be latched
    assert!(!s.select(&key_frame_on_layer(0, 2), 0).is_selected);
    assert!(!s.get_current().is_valid());
    assert!(!s.select(&key_frame_on_layer(1, 2), 1).is_selected);
    assert!(!s.get_current().is_valid());

    // the target layer key frame latches directly
    assert!(s.select(&key_frame_on_layer(2, 2), 2).is_selected);
    assert_eq!(s.get_current().spatial, 2);
}

// Acquisition follows whatever target the allocator set: when the target is lowered (e.g. the
// acquisition grace expired and the allocator fell back to the highest layer seen), the selector
// latches that lower layer directly. This is the fallback path that prevents a stall when the
// originally requested layer never shows up.
// simulcast_test.go:62-77
#[test]
fn test_simulcast_select_acquires_lowered_target() {
    let mut s = Simulcast::new();
    s.set_enable_start_at_desired_quality(true);
    s.set_max(layer(2, 2));
    s.set_max_seen(layer(1, 2));
    // allocator dropped the target to the highest layer actually seen
    s.set_target(layer(1, 2));
    s.set_request_spatial(1);
    s.set_current(INVALID_LAYER);

    assert!(!s.select(&key_frame_on_layer(0, 2), 0).is_selected);
    assert!(!s.get_current().is_valid());

    assert!(s.select(&key_frame_on_layer(1, 2), 1).is_selected);
    assert_eq!(s.get_current().spatial, 1);
}
