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

// Rust port of pkg/sfu/videolayerselector/temporallayerselector/vp8.go at LiveKit v1.14.1
// (8a74bad9). Changed: translated to Rust; differences none.

use super::TemporalLayerSelector;
use crate::packet::PacketInfo;

// vp8.go:22-30. Go's struct holds only the logger.
#[derive(Debug, Clone, Copy, Default)]
pub struct Vp8;

impl Vp8 {
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl TemporalLayerSelector for Vp8 {
    // vp8.go:32-65, Select
    fn select(&self, ext_pkt: &PacketInfo<'_>, current: i32, target: i32) -> (i32, i32) {
        let mut this = current;
        let mut next = current;
        if current == target {
            return (this, next);
        }

        let Some(vp8) = &ext_pkt.vp8 else {
            return (this, next);
        };

        let tid = ext_pkt.temporal;
        if current < target {
            // Up-switch only where nothing dropped can be referenced: a layer sync
            // (Y) frame depends only on TL0 (RFC 7741), a key frame refreshes all
            // reference buffers. Key frames also cover encoders that never set Y.
            // A sync frame raises one layer at a time, the layers in between would
            // otherwise forward frames that reference their dropped frames.
            if vp8.is_key_frame && tid <= target {
                this = target;
                next = target;
            } else if tid == current.wrapping_add(1) && tid <= target && vp8.s && vp8.y {
                this = tid;
                next = tid;
            }
        } else if ext_pkt.marker {
            next = target;
        }
        (this, next)
    }

    fn debug_name(&self) -> &'static str {
        "vp8"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::vp8::Vp8Descriptor;

    fn packet(temporal: i32, vp8: Option<Vp8Descriptor>, marker: bool) -> PacketInfo<'static> {
        PacketInfo {
            ext_sequence_number: 0,
            ext_timestamp: 0,
            ssrc: 0,
            payload_type: 0,
            marker,
            payload: &[],
            spatial: -1,
            temporal,
            is_key_frame: false,
            vp8,
            is_out_of_order: false,
            arrival: 0,
        }
    }

    fn descriptor(is_key_frame: bool, s: bool, y: bool) -> Option<Vp8Descriptor> {
        Some(Vp8Descriptor {
            is_key_frame,
            s,
            y,
            ..Vp8Descriptor::default()
        })
    }

    fn select(pkt: &PacketInfo<'_>, current: i32, target: i32) -> (i32, i32) {
        Vp8::new().select(pkt, current, target)
    }

    #[test]
    fn a_key_frame_goes_straight_to_the_target() {
        let key = packet(0, descriptor(true, false, false), false);
        assert_eq!(select(&key, 0, 2), (2, 2));
        assert_eq!(select(&key, -1, 1), (1, 1));
        let above = packet(2, descriptor(true, true, true), false);
        assert_eq!(select(&above, 0, 1), (0, 0));
    }

    #[test]
    fn a_sync_frame_raises_one_layer() {
        let sync = |tid| packet(tid, descriptor(false, true, true), false);
        assert_eq!(select(&sync(1), 0, 2), (1, 1));
        assert_eq!(select(&sync(2), 0, 2), (0, 0));
        assert_eq!(select(&sync(1), 0, 1), (1, 1));
        assert_eq!(select(&sync(0), -1, 2), (0, 0));
    }

    #[test]
    fn a_sync_frame_needs_the_start_and_sync_bits() {
        for (s, y) in [(false, true), (true, false), (false, false)] {
            let pkt = packet(1, descriptor(false, s, y), true);
            assert_eq!(select(&pkt, 0, 2), (0, 0), "s {s}, y {y}");
        }
    }

    #[test]
    fn a_step_down_waits_for_the_end_of_the_frame() {
        let middle = packet(2, descriptor(false, true, true), false);
        assert_eq!(select(&middle, 2, 0), (2, 2));
        let end = packet(2, descriptor(false, false, false), true);
        assert_eq!(select(&end, 2, 0), (2, 0));
    }

    #[test]
    fn nothing_moves_at_the_target_or_without_a_descriptor() {
        let key = packet(0, descriptor(true, true, true), true);
        assert_eq!(select(&key, 1, 1), (1, 1));
        let bare = packet(0, None, true);
        assert_eq!(select(&bare, 2, 0), (2, 2));
        assert_eq!(select(&bare, 0, 2), (0, 0));
    }
}
