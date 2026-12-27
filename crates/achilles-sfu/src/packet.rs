//! What the engine knows about a received packet. The fields this crate reads of LiveKit's
//! `buffer.ExtPacket` (`pkg/sfu/buffer/buffer_base.go:81` at `8a74bad9`).

use crate::codec::vp8::{Vp8Descriptor, Vp8Error};

/// Nanoseconds on a clock that never goes back, as Go's `mono.UnixNano()`.
pub type MonoNanos = i64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PacketInfo<'a> {
    /// Unwrapped on the receive side.
    pub ext_sequence_number: u64,
    pub ext_timestamp: u64,
    pub ssrc: u32,
    pub payload_type: u8,
    pub marker: bool,
    /// The RTP payload. Only its length and, for VP8, its descriptor are read.
    pub payload: &'a [u8],
    pub spatial: i32,
    pub temporal: i32,
    pub is_key_frame: bool,
    /// `None` when the payload is not VP8 or its descriptor did not parse.
    pub vp8: Option<Vp8Descriptor>,
    pub is_out_of_order: bool,
    pub arrival: MonoNanos,
}

impl PacketInfo<'_> {
    /// Fills `vp8`, `temporal` and `is_key_frame` from the payload, as `buffer_base.go:1389-1408`
    /// does for a VP8 packet without a dependency descriptor. LiveKit drops a packet whose
    /// descriptor does not parse. `spatial` is the caller's: LiveKit sets -1 for VP8.
    pub fn with_vp8(mut self) -> Result<Self, Vp8Error> {
        // buffer_base.go:1324-1339, a padding-only packet is kept and never parsed
        if self.payload.is_empty() {
            self.vp8 = None;
            self.temporal = -1;
            self.is_key_frame = false;
            return Ok(self);
        }
        let vp8 = Vp8Descriptor::parse(self.payload)?;
        self.is_key_frame = vp8.is_key_frame;
        self.temporal = i32::from(vp8.tid);
        self.vp8 = Some(vp8);
        Ok(self)
    }
}
