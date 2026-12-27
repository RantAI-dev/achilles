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

// Rust port of pkg/sfu/codecmunger/codecmunger.go at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences: `seed_state` takes only the VP8 state, where Go takes any value.
// Go's interface is an enum here, because NewVP8FromOther asks which munger it got.

//! Port of `pkg/sfu/codecmunger`: rewriting of codec header numbers. Left out: `ddtemporal.go`,
//! the dependency descriptor.

mod null;
mod ordered_map;
mod vp8;

pub use null::{Null, NullDebugState};
pub use vp8::{Vp8, Vp8DebugState};

use crate::codec::vp8::Vp8Error;
use crate::packet::PacketInfo;

// codecmunger.go:30-31
/// The largest codec header the mungers produce (VP8: 6 bytes).
pub const MAX_HEADER_SIZE: usize = 8;

/// Go's sentinel errors, `codecmunger.go:23-28`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodecMungerError {
    NotVp8,
    OutOfOrderVp8PictureIdCacheMiss,
    FilteredTemporalLayer,
    /// Only the dependency descriptor munger, which is not ported, returns it.
    FilteredOutOfOrder,
    /// The rewritten descriptor could not be written.
    Descriptor(Vp8Error),
}

impl std::fmt::Display for CodecMungerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotVp8 => f.write_str("not VP8"),
            Self::OutOfOrderVp8PictureIdCacheMiss => {
                f.write_str("out-of-order VP8 picture id not found in cache")
            }
            Self::FilteredTemporalLayer => f.write_str("filtered temporal layer"),
            Self::FilteredOutOfOrder => f.write_str("filtered out-of-order packet"),
            Self::Descriptor(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for CodecMungerError {}

impl From<Vp8Error> for CodecMungerError {
    fn from(error: Vp8Error) -> Self {
        Self::Descriptor(error)
    }
}

/// A rewritten descriptor. It replaces the first bytes of the payload.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CodecHeader {
    pub bytes: [u8; MAX_HEADER_SIZE],
    pub len: usize,
}

impl CodecHeader {
    #[must_use]
    pub fn as_slice(&self) -> &[u8] {
        self.bytes.get(..self.len).unwrap_or(&self.bytes)
    }
}

/// The fields of `livekit.VP8MungerState` the VP8 munger hands to its successor.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Vp8MungerState {
    pub ext_last_picture_id: i32,
    pub picture_id_used: bool,
    pub last_tl0_pic_idx: u32,
    pub tl0_pic_idx_used: bool,
    pub tid_used: bool,
    pub last_key_idx: u32,
    pub key_idx_used: bool,
}

// codecmunger.go:33-45, CodecMunger
#[derive(Debug, Clone)]
pub enum CodecMunger {
    Null(Null),
    Vp8(Vp8),
}

impl CodecMunger {
    #[must_use]
    pub fn get_state(&self) -> Option<Vp8MungerState> {
        match self {
            Self::Null(null) => null.get_state(),
            Self::Vp8(vp8) => Some(vp8.get_state()),
        }
    }

    pub fn seed_state(&mut self, state: Option<&Vp8MungerState>) {
        match self {
            Self::Null(null) => null.seed_state(state),
            Self::Vp8(vp8) => vp8.seed_state(state),
        }
    }

    pub fn set_last(&mut self, ext_pkt: &PacketInfo<'_>) {
        match self {
            Self::Null(null) => null.set_last(ext_pkt),
            Self::Vp8(vp8) => vp8.set_last(ext_pkt),
        }
    }

    pub fn update_offsets(&mut self, ext_pkt: &PacketInfo<'_>) {
        match self {
            Self::Null(null) => null.update_offsets(ext_pkt),
            Self::Vp8(vp8) => vp8.update_offsets(ext_pkt),
        }
    }

    pub fn update_and_get(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        sn_out_of_order: bool,
        sn_has_gap: bool,
        max_temporal_layer: i32,
    ) -> Result<(usize, CodecHeader), CodecMungerError> {
        match self {
            Self::Null(null) => {
                null.update_and_get(ext_pkt, sn_out_of_order, sn_has_gap, max_temporal_layer)
            }
            Self::Vp8(vp8) => {
                vp8.update_and_get(ext_pkt, sn_out_of_order, sn_has_gap, max_temporal_layer)
            }
        }
    }

    pub fn update_and_get_padding(
        &mut self,
        new_picture: bool,
    ) -> Result<CodecHeader, CodecMungerError> {
        match self {
            Self::Null(null) => null.update_and_get_padding(new_picture),
            Self::Vp8(vp8) => vp8.update_and_get_padding(new_picture),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_null_munger_changes_nothing_and_has_no_state() {
        let mut null = CodecMunger::Null(Null::new());
        assert_eq!(
            null.update_and_get_padding(true),
            Ok(CodecHeader::default())
        );
        assert_eq!(null.get_state(), None);
    }

    #[test]
    fn a_null_munger_ignores_every_packet() {
        // null.go:42-50
        let packet = PacketInfo {
            ext_sequence_number: 1,
            ext_timestamp: 2,
            ssrc: 3,
            payload_type: 96,
            marker: true,
            payload: &[],
            spatial: -1,
            temporal: 2,
            is_key_frame: true,
            vp8: Some(crate::codec::vp8::Vp8Descriptor::default()),
            is_out_of_order: false,
            arrival: 0,
        };
        let mut null = Null::new();
        null.set_last(&packet);
        null.update_offsets(&packet);
        assert_eq!(
            null.update_and_get(&packet, true, true, -1),
            Ok((0, CodecHeader::default()))
        );
        assert_eq!(null.debug_state(), NullDebugState { seeded_state: None });
    }

    #[test]
    fn a_vp8_munger_made_from_another_takes_its_numbers() {
        let state = Vp8MungerState {
            ext_last_picture_id: 40_000,
            picture_id_used: true,
            last_tl0_pic_idx: 0x0102,
            tl0_pic_idx_used: true,
            tid_used: true,
            last_key_idx: 0x0105,
            key_idx_used: true,
        };
        // vp8.go:99 and 101, `uint8(...)` of the state
        let cut = Vp8MungerState {
            last_tl0_pic_idx: 2,
            last_key_idx: 5,
            ..state.clone()
        };

        let mut null = CodecMunger::Null(Null::new());
        assert_eq!(
            Vp8::from_other(&null).get_state(),
            Vp8::new().get_state(),
            "nothing was seeded"
        );
        null.seed_state(Some(&state));
        assert_eq!(Vp8::from_other(&null).get_state(), cut);

        let mut vp8 = Vp8::new();
        vp8.seed_state(Some(&state));
        vp8.seed_state(None);
        let vp8 = CodecMunger::Vp8(vp8);
        assert_eq!(Vp8::from_other(&vp8).get_state(), cut);
    }
}
