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

// Rust port of pkg/sfu/codecmunger/vp8.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to
// Rust; differences: `seed_state` takes only the VP8 state, where Go also takes its codec wrapper.

use super::ordered_map::OrderedMap;
use super::{CodecHeader, CodecMunger, CodecMungerError, MAX_HEADER_SIZE, Vp8MungerState};
use crate::codec::vp8::{Vp8Descriptor, vpx_picture_id_size_diff};
use crate::packet::PacketInfo;

// vp8.go:27-31
const MISSING_PICTURE_IDS_THRESHOLD: usize = 50;
const DROPPED_PICTURE_IDS_THRESHOLD: usize = 20;
const EXEMPTED_PICTURE_IDS_THRESHOLD: usize = 20;

// -----------------------------------------------------------

// vp8.go:35-53
#[derive(Debug, Clone, Default)]
pub struct Vp8 {
    picture_id_wrap_handler: Vp8PictureIdWrapHandler,
    ext_last_picture_id: i32,
    picture_id_offset: i32,
    picture_id_used: bool,
    last_tl0_pic_idx: u8,
    tl0_pic_idx_offset: u8,
    tl0_pic_idx_used: bool,
    tid_used: bool,
    last_key_idx: u8,
    key_idx_offset: u8,
    key_idx_used: bool,

    missing_picture_ids: OrderedMap<i32>,
    dropped_picture_ids: OrderedMap<bool>,
    exempted_picture_ids: OrderedMap<bool>,
}

/// Every field of the Go struct, the three caches oldest first.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Vp8DebugState {
    pub max_picture_id: i32,
    pub max_m_bit: bool,
    pub total_wrap: i32,
    pub last_wrap: i32,
    pub ext_last_picture_id: i32,
    pub picture_id_offset: i32,
    pub picture_id_used: bool,
    pub last_tl0_pic_idx: u8,
    pub tl0_pic_idx_offset: u8,
    pub tl0_pic_idx_used: bool,
    pub tid_used: bool,
    pub last_key_idx: u8,
    pub key_idx_offset: u8,
    pub key_idx_used: bool,
    pub missing_picture_ids: Vec<(i32, i32)>,
    pub dropped_picture_ids: Vec<(i32, bool)>,
    pub exempted_picture_ids: Vec<(i32, bool)>,
}

impl Vp8 {
    // vp8.go:55-62, NewVP8
    #[must_use]
    pub fn new() -> Self {
        Self {
            missing_picture_ids: OrderedMap::new(),
            dropped_picture_ids: OrderedMap::new(),
            exempted_picture_ids: OrderedMap::new(),
            ..Self::default()
        }
    }

    // vp8.go:64-73, NewVP8FromOther
    #[must_use]
    pub fn from_other(cm: &CodecMunger) -> Self {
        let mut v = Self::new();
        match cm {
            CodecMunger::Null(null) => v.seed_state(null.get_seeded_state()),
            CodecMunger::Vp8(other) => v.seed_state(Some(&other.get_state())),
        }
        v
    }

    // vp8.go:75-85, GetState
    #[must_use]
    pub fn get_state(&self) -> Vp8MungerState {
        Vp8MungerState {
            ext_last_picture_id: self.ext_last_picture_id,
            picture_id_used: self.picture_id_used,
            last_tl0_pic_idx: u32::from(self.last_tl0_pic_idx),
            tl0_pic_idx_used: self.tl0_pic_idx_used,
            tid_used: self.tid_used,
            last_key_idx: u32::from(self.last_key_idx),
            key_idx_used: self.key_idx_used,
        }
    }

    // vp8.go:87-104, SeedState
    pub fn seed_state(&mut self, state: Option<&Vp8MungerState>) {
        if let Some(state) = state {
            self.ext_last_picture_id = state.ext_last_picture_id;
            self.picture_id_used = state.picture_id_used;
            self.last_tl0_pic_idx = low_byte(state.last_tl0_pic_idx);
            self.tl0_pic_idx_used = state.tl0_pic_idx_used;
            self.tid_used = state.tid_used;
            self.last_key_idx = low_byte(state.last_key_idx);
            self.key_idx_used = state.key_idx_used;
        }
    }

    // vp8.go:106-129, SetLast
    pub fn set_last(&mut self, ext_pkt: &PacketInfo<'_>) {
        let Some(vp8) = &ext_pkt.vp8 else {
            return;
        };

        self.picture_id_used = vp8.i;
        if self.picture_id_used {
            self.picture_id_wrap_handler
                .init(i32::from(vp8.picture_id).wrapping_sub(1), vp8.m);
            self.ext_last_picture_id = i32::from(vp8.picture_id);
        }

        self.tl0_pic_idx_used = vp8.l;
        if self.tl0_pic_idx_used {
            self.last_tl0_pic_idx = vp8.tl0_pic_idx;
        }

        self.tid_used = vp8.t;

        self.key_idx_used = vp8.k;
        if self.key_idx_used {
            self.last_key_idx = vp8.key_idx;
        }
    }

    // vp8.go:131-154, UpdateOffsets
    pub fn update_offsets(&mut self, ext_pkt: &PacketInfo<'_>) {
        let Some(vp8) = &ext_pkt.vp8 else {
            return;
        };

        if self.picture_id_used {
            self.picture_id_wrap_handler
                .init(i32::from(vp8.picture_id).wrapping_sub(1), vp8.m);
            self.picture_id_offset = i32::from(vp8.picture_id)
                .wrapping_sub(self.ext_last_picture_id)
                .wrapping_sub(1);
        }

        if self.tl0_pic_idx_used {
            self.tl0_pic_idx_offset = vp8
                .tl0_pic_idx
                .wrapping_sub(self.last_tl0_pic_idx)
                .wrapping_sub(1);
        }

        if self.key_idx_used {
            self.key_idx_offset =
                vp8.key_idx.wrapping_sub(self.last_key_idx).wrapping_sub(1) & 0x1f;
        }

        // clear picture id caches on layer switch
        self.missing_picture_ids = OrderedMap::new();
        self.dropped_picture_ids = OrderedMap::new();
        self.exempted_picture_ids = OrderedMap::new();
    }

    // vp8.go:156-314, UpdateAndGet
    /// Returns the incoming descriptor size and the rewritten descriptor.
    pub fn update_and_get(
        &mut self,
        ext_pkt: &PacketInfo<'_>,
        sn_out_of_order: bool,
        sn_has_gap: bool,
        max_temporal_layer: i32,
    ) -> Result<(usize, CodecHeader), CodecMungerError> {
        let Some(vp8) = &ext_pkt.vp8 else {
            return Err(CodecMungerError::NotVp8);
        };

        let ext_picture_id = self.picture_id_wrap_handler.unwrap(vp8.picture_id, vp8.m);

        // if out-of-order, look up missing picture id cache
        if sn_out_of_order {
            let Some(picture_id_offset) = self.missing_picture_ids.get(ext_picture_id) else {
                return Err(CodecMungerError::OutOfOrderVp8PictureIdCacheMiss);
            };

            // the out-of-order picture id cannot be deleted from the cache
            // as there could more than one packet in a picture and more
            // than one packet of a picture could come out-of-order.
            // To prevent picture id cache from growing, it is truncated
            // when it reaches a certain size.

            let munged_picture_id = picture_id_bits(ext_picture_id.wrapping_sub(picture_id_offset));
            return munged_header(
                vp8,
                munged_picture_id,
                vp8.tl0_pic_idx.wrapping_sub(self.tl0_pic_idx_offset),
                vp8.key_idx.wrapping_sub(self.key_idx_offset),
            );
        }

        let prev_max_picture_id = self.picture_id_wrap_handler.max_picture_id();
        self.picture_id_wrap_handler
            .update_max_picture_id(ext_picture_id, vp8.m);

        // if there is a gap in sequence number, record possible pictures that
        // the missing packets can belong to in missing picture id cache.
        // The missing picture cache should contain the previous picture id
        // and the current picture id and all the intervening pictures.
        // This is to handle a scenario as follows
        //   o Packet 10 -> Picture ID 10
        //   o Packet 11 -> missing
        //   o Packet 12 -> Picture ID 11
        // In this case, Packet 11 could belong to either Picture ID 10 (last packet of that picture)
        // or Picture ID 11 (first packet of the current picture). Although in this simple case,
        // it is possible to deduce that (for example by looking at previous packet's RTP marker
        // and check if that was the last packet of Picture 10), it could get complicated when
        // the gap is larger.
        if sn_has_gap {
            // Only the newest entries can survive cache trimming. Use a bounded
            // int64 walk so an extended picture ID at MaxInt32 cannot wrap the loop.
            let mut first = i64::from(prev_max_picture_id);
            let last = i64::from(ext_picture_id);
            let threshold = i64::try_from(MISSING_PICTURE_IDS_THRESHOLD).unwrap_or(i64::MAX);
            if last.wrapping_sub(first) >= threshold {
                first = last.wrapping_sub(threshold).wrapping_add(1);
            }
            for picture_id in first..=last {
                // Go's `int32(pictureID)`: both ends came from an i32.
                let Ok(lost_picture_id) = i32::try_from(picture_id) else {
                    continue;
                };
                // Record missing only if picture id was not dropped. This is to avoid a subsequent packet of dropped frame going through.
                // A sequence like this
                //   o Packet 10 - Picture 11 - TID that should be dropped
                //   o Packet 11 - missing - belongs to Picture 11 still
                //   o Packet 12 - Picture 12 - will be reported as GAP, so missing picture id mapping will be set up for Picture 11 also.
                //   o Next packet - Packet 11 - this will use the wrong offset from missing pictures cache
                if self.dropped_picture_ids.get(lost_picture_id).is_none() {
                    self.missing_picture_ids
                        .set(lost_picture_id, self.picture_id_offset);
                }
            }

            // trim cache if necessary
            trim(&mut self.missing_picture_ids, MISSING_PICTURE_IDS_THRESHOLD);

            // if there is a gap, packet is forwarded irrespective of temporal layer as it cannot be determined
            // which layer the missing packets belong to. A layer could have multiple packets. So, keep track
            // of pictures that are forwarded even though they will be filtered out based on temporal layer
            // requirements. That allows forwarding of the complete picture.
            if ext_pkt.temporal > max_temporal_layer {
                self.exempted_picture_ids.set(ext_picture_id, true);
                // trim cache if necessary
                trim(
                    &mut self.exempted_picture_ids,
                    EXEMPTED_PICTURE_IDS_THRESHOLD,
                );
            }
        } else if ext_pkt.temporal > max_temporal_layer {
            // drop only if not exempted
            if self.exempted_picture_ids.get(ext_picture_id).is_none() {
                // adjust only once per picture as a picture could have multiple packets
                if vp8.i && prev_max_picture_id != ext_picture_id {
                    // keep track of dropped picture ids so that they do not get into the missing picture cache
                    self.dropped_picture_ids.set(ext_picture_id, true);
                    // trim cache if necessary
                    trim(&mut self.dropped_picture_ids, DROPPED_PICTURE_IDS_THRESHOLD);

                    self.picture_id_offset = self.picture_id_offset.wrapping_add(1);
                }
                return Err(CodecMungerError::FilteredTemporalLayer);
            }
        }

        // in-order incoming sequence number, may or may not be contiguous.
        // In the case of loss (i.e. incoming sequence number is not contiguous),
        // forward even if it is a filtered layer. With temporal scalability,
        // it is unclear if the current packet should be dropped if it is not
        // contiguous. Hence, forward anything that is not contiguous.
        // Reference: http://www.rtcbits.com/2017/04/howto-implement-temporal-scalability.html
        let ext_munged_picture_id = ext_picture_id.wrapping_sub(self.picture_id_offset);
        let munged_picture_id = picture_id_bits(ext_munged_picture_id);
        let munged_tl0_pic_idx = vp8.tl0_pic_idx.wrapping_sub(self.tl0_pic_idx_offset);
        let munged_key_idx = vp8.key_idx.wrapping_sub(self.key_idx_offset) & 0x1f;

        self.ext_last_picture_id = ext_munged_picture_id;
        self.last_tl0_pic_idx = munged_tl0_pic_idx;
        self.last_key_idx = munged_key_idx;

        munged_header(vp8, munged_picture_id, munged_tl0_pic_idx, munged_key_idx)
    }

    // vp8.go:316-375, UpdateAndGetPadding
    pub fn update_and_get_padding(
        &mut self,
        new_picture: bool,
    ) -> Result<CodecHeader, CodecMungerError> {
        let offset = u8::from(new_picture);

        let mut header_size = 1_usize;
        if self.picture_id_used || self.tl0_pic_idx_used || self.tid_used || self.key_idx_used {
            header_size = header_size.saturating_add(1);
        }

        let mut ext_picture_id = self.ext_last_picture_id;
        if self.picture_id_used {
            ext_picture_id = self.ext_last_picture_id.wrapping_add(i32::from(offset));
            self.ext_last_picture_id = ext_picture_id;
            self.picture_id_offset = self.picture_id_offset.wrapping_sub(i32::from(offset));
            if (ext_picture_id & 0x7fff) > 127 {
                header_size = header_size.saturating_add(2);
            } else {
                header_size = header_size.saturating_add(1);
            }
        }
        let picture_id = picture_id_bits(ext_picture_id);

        let mut tl0_pic_idx = 0_u8;
        if self.tl0_pic_idx_used {
            tl0_pic_idx = self.last_tl0_pic_idx.wrapping_add(offset);
            self.last_tl0_pic_idx = tl0_pic_idx;
            self.tl0_pic_idx_offset = self.tl0_pic_idx_offset.wrapping_sub(offset);
            header_size = header_size.saturating_add(1);
        }

        if self.tid_used || self.key_idx_used {
            header_size = header_size.saturating_add(1);
        }

        let mut key_idx = 0_u8;
        if self.key_idx_used {
            key_idx = self.last_key_idx.wrapping_add(offset) & 0x1f;
            self.last_key_idx = key_idx;
            self.key_idx_offset = self.key_idx_offset.wrapping_sub(offset);
        }

        let vp8_packet = Vp8Descriptor {
            first_byte: 0x10, // partition 0, start of VP8 Partition, reference frame
            s: false,
            i: self.picture_id_used,
            m: picture_id > 127,
            picture_id,
            l: self.tl0_pic_idx_used,
            tl0_pic_idx,
            t: self.tid_used,
            tid: 0,
            y: true,
            k: self.key_idx_used,
            key_idx,
            is_key_frame: true,
            header_size,
        };
        let (bytes, len) = vp8_packet.marshal()?;
        Ok(CodecHeader { bytes, len })
    }

    // vp8.go:377-380, PictureIdOffset, for testing only
    #[cfg(test)]
    pub(super) fn picture_id_offset(&self, ext_picture_id: i32) -> Option<i32> {
        self.missing_picture_ids.get(ext_picture_id)
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> Vp8DebugState {
        let handler = &self.picture_id_wrap_handler;
        Vp8DebugState {
            max_picture_id: handler.max_picture_id,
            max_m_bit: handler.max_m_bit,
            total_wrap: handler.total_wrap,
            last_wrap: handler.last_wrap,
            ext_last_picture_id: self.ext_last_picture_id,
            picture_id_offset: self.picture_id_offset,
            picture_id_used: self.picture_id_used,
            last_tl0_pic_idx: self.last_tl0_pic_idx,
            tl0_pic_idx_offset: self.tl0_pic_idx_offset,
            tl0_pic_idx_used: self.tl0_pic_idx_used,
            tid_used: self.tid_used,
            last_key_idx: self.last_key_idx,
            key_idx_offset: self.key_idx_offset,
            key_idx_used: self.key_idx_used,
            missing_picture_ids: self.missing_picture_ids.entries(),
            dropped_picture_ids: self.dropped_picture_ids.entries(),
            exempted_picture_ids: self.exempted_picture_ids.entries(),
        }
    }
}

// vp8.go:178-198 and 294-313: the descriptor both paths of UpdateAndGet build and marshal
fn munged_header(
    vp8: &Vp8Descriptor,
    picture_id: u16,
    tl0_pic_idx: u8,
    key_idx: u8,
) -> Result<(usize, CodecHeader), CodecMungerError> {
    let m = picture_id > 127;
    let vp8_packet = Vp8Descriptor {
        first_byte: vp8.first_byte,
        s: false,
        i: vp8.i,
        m,
        picture_id,
        l: vp8.l,
        tl0_pic_idx,
        t: vp8.t,
        tid: vp8.tid,
        y: vp8.y,
        k: vp8.k,
        key_idx,
        is_key_frame: vp8.is_key_frame,
        header_size: vp8
            .header_size
            .saturating_add_signed(vpx_picture_id_size_diff(m, vp8.m)),
    };
    let mut bytes = [0; MAX_HEADER_SIZE];
    let len = vp8_packet.marshal_to(&mut bytes)?;
    Ok((vp8.header_size, CodecHeader { bytes, len }))
}

// `el := Front(); Delete(el.Key)` while the cache is over its limit
fn trim<V: Copy>(cache: &mut OrderedMap<V>, limit: usize) {
    while cache.len() > limit {
        let Some(key) = cache.front() else { break };
        cache.delete(key);
    }
}

// `uint16(x & 0x7fff)`
fn picture_id_bits(ext_picture_id: i32) -> u16 {
    let [_, _, high, low] = (ext_picture_id & 0x7fff).to_be_bytes();
    u16::from_be_bytes([high, low])
}

// `uint8(x)` of a uint32
fn low_byte(value: u32) -> u8 {
    let [_, _, _, low] = value.to_be_bytes();
    low
}

// -----------------------------

// VP8PictureIdWrapHandler
// vp8.go:385-387
fn is_wrapping_7_bit(val1: i32, val2: i32) -> bool {
    val2 < val1 && val1.wrapping_sub(val2) > (1 << 6)
}

// vp8.go:389-391
fn is_wrapping_15_bit(val1: i32, val2: i32) -> bool {
    val2 < val1 && val1.wrapping_sub(val2) > (1 << 14)
}

// vp8.go:393-398
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Vp8PictureIdWrapHandler {
    pub(super) max_picture_id: i32,
    pub(super) max_m_bit: bool,
    pub(super) total_wrap: i32,
    pub(super) last_wrap: i32,
}

impl Vp8PictureIdWrapHandler {
    // vp8.go:400-405, Init
    pub(super) fn init(&mut self, ext_picture_id: i32, m_bit: bool) {
        self.max_picture_id = ext_picture_id;
        self.max_m_bit = m_bit;
        self.total_wrap = 0;
        self.last_wrap = 0;
    }

    // vp8.go:407-409, MaxPictureId
    pub(super) fn max_picture_id(&self) -> i32 {
        self.max_picture_id
    }

    // unwrap picture id and update the maxPictureId. return unwrapped value
    // vp8.go:411-495, Unwrap
    pub(super) fn unwrap(&mut self, picture_id: u16, m_bit: bool) -> i32 {
        //
        // VP8 Picture ID is specified very flexibly.
        //
        // Reference: https://datatracker.ietf.org/doc/html/draft-ietf-payload-vp8
        //
        // Quoting from the RFC
        // ----------------------------
        // PictureID:  7 or 15 bits (shown left and right, respectively, in
        //    Figure 2) not including the M bit.  This is a running index of
        //    the frames, which MAY start at a random value, MUST increase by
        //    1 for each subsequent frame, and MUST wrap to 0 after reaching
        //    the maximum ID (all bits set).  The 7 or 15 bits of the
        //    PictureID go from most significant to least significant,
        //    beginning with the first bit after the M bit.  The sender
        //    chooses a 7 or 15 bit index and sets the M bit accordingly.
        //    The receiver MUST NOT assume that the number of bits in
        //    PictureID stay the same through the session.  Having sent a
        //    7-bit PictureID with all bits set to 1, the sender may either
        //    wrap the PictureID to 0, or extend to 15 bits and continue
        //    incrementing
        // ----------------------------
        //
        // While in practice, senders may not switch between modes indiscriminately,
        // it is possible that small picture ids are sent in 7 bits and then switch
        // to 15 bits. But, to ensure correctness, this code keeps track of how much
        // quantity has wrapped and uses that to figure out if the incoming picture id
        // is newer OR out-of-order.
        //
        let mut max_picture_id = self.max_picture_id;
        // maxPictureId can be -1 at the start
        if max_picture_id > 0 {
            if self.max_m_bit {
                max_picture_id = self.max_picture_id & 0x7fff;
            } else {
                max_picture_id = self.max_picture_id & 0x7f;
            }
        }

        let mut new_picture_id = if m_bit {
            i32::from(picture_id & 0x7fff)
        } else {
            i32::from(picture_id & 0x7f)
        };

        //
        // if the new picture id is too far ahead of max, i.e. more than half of last wrap,
        // it is out-of-order, unwrap backwards
        //
        if self.total_wrap > 0
            && self.max_picture_id.wrapping_add(self.last_wrap >> 1)
                < new_picture_id.wrapping_add(self.total_wrap)
        {
            return new_picture_id
                .wrapping_add(self.total_wrap)
                .wrapping_sub(self.last_wrap);
        }

        //
        // check for wrap around based on mode of previous picture id.
        // There are three cases here
        //   1. Wrapping from 15-bit -> 8-bit (32767 -> 0)
        //   2. Wrapping from 15-bit -> 15-bit (32767 -> 0)
        //   3. Wrapping from 8-bit -> 8-bit (127 -> 0)
        // In all cases, looking at the mode of previous picture id will
        // ensure that we are calculating the wrap properly.
        //
        let mut wrap = 0_i32;
        if self.max_m_bit {
            if is_wrapping_15_bit(max_picture_id, new_picture_id) {
                wrap = 1 << 15;
            }
        } else if is_wrapping_7_bit(max_picture_id, new_picture_id) {
            wrap = 1 << 7;
        }

        self.total_wrap = self.total_wrap.wrapping_add(wrap);
        if wrap != 0 {
            self.last_wrap = wrap;
        }
        new_picture_id = new_picture_id.wrapping_add(self.total_wrap);

        new_picture_id
    }

    // vp8.go:497-500, UpdateMaxPictureId
    pub(super) fn update_max_picture_id(&mut self, ext_picture_id: i32, m_bit: bool) {
        self.max_picture_id = ext_picture_id;
        self.max_m_bit = m_bit;
    }
}

#[cfg(test)]
#[path = "vp8_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "vp8_wrap_tests.rs"]
mod wrap_tests;
