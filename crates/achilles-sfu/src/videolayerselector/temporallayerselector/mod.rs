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

// Rust port of pkg/sfu/videolayerselector/temporallayerselector/temporallayerselector.go at
// LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences none.

//! Port of `pkg/sfu/videolayerselector/temporallayerselector`. Left out:
//! `dependencydescriptor.go`, and `null.go` for codecs without temporal filtering.

mod vp8;

pub use vp8::Vp8;

use crate::packet::PacketInfo;

// temporallayerselector.go:19-21
pub trait TemporalLayerSelector: std::fmt::Debug {
    /// Returns the temporal layer of this packet's forwarding and the one for the next packets.
    fn select(&self, ext_pkt: &PacketInfo<'_>, current: i32, target: i32) -> (i32, i32);

    #[doc(hidden)]
    fn debug_name(&self) -> &'static str;
}
