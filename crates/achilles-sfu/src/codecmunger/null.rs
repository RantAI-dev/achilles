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

// Rust port of pkg/sfu/codecmunger/null.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to
// Rust; differences: `seed_state` keeps only the VP8 state, where Go keeps any value.

use super::{CodecHeader, CodecMungerError, Vp8MungerState};
use crate::packet::PacketInfo;

// null.go:22-24
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Null {
    seeded_state: Option<Vp8MungerState>,
}

/// Every field of the Go struct.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NullDebugState {
    pub seeded_state: Option<Vp8MungerState>,
}

impl Null {
    // null.go:26-28, NewNull
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    // null.go:30-32, GetState
    #[must_use]
    pub fn get_state(&self) -> Option<Vp8MungerState> {
        None
    }

    // null.go:34-36, SeedState
    pub fn seed_state(&mut self, state: Option<&Vp8MungerState>) {
        self.seeded_state = state.cloned();
    }

    // null.go:38-40, GetSeededState
    #[must_use]
    pub fn get_seeded_state(&self) -> Option<&Vp8MungerState> {
        self.seeded_state.as_ref()
    }

    // null.go:42-43, SetLast
    pub fn set_last(&mut self, _ext_pkt: &PacketInfo<'_>) {}

    // null.go:45-46, UpdateOffsets
    pub fn update_offsets(&mut self, _ext_pkt: &PacketInfo<'_>) {}

    // null.go:48-50, UpdateAndGet
    pub fn update_and_get(
        &mut self,
        _ext_pkt: &PacketInfo<'_>,
        _sn_out_of_order: bool,
        _sn_has_gap: bool,
        _max_temporal_layer: i32,
    ) -> Result<(usize, CodecHeader), CodecMungerError> {
        Ok((0, CodecHeader::default()))
    }

    // null.go:52-54, UpdateAndGetPadding
    pub fn update_and_get_padding(
        &mut self,
        _new_picture: bool,
    ) -> Result<CodecHeader, CodecMungerError> {
        Ok(CodecHeader::default())
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> NullDebugState {
        NullDebugState {
            seeded_state: self.seeded_state.clone(),
        }
    }
}
