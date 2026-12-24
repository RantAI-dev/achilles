//! What the engine knows about a received packet. The fields this crate reads of LiveKit's
//! `buffer.ExtPacket` (`pkg/sfu/buffer/buffer_base.go:81` at `8a74bad9`).

use crate::codec::vp8::Vp8Descriptor;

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
