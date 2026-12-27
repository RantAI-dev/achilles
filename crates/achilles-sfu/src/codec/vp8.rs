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

// Rust port of pkg/codec/vp8.go, helpers.go (VPxPictureIdSizeDiff) and keyframe.go (IsVP8KeyFrame)
// of github.com/livekit/mediatransportutil v0.0.0-20261116220501-6af81419a977, the version LiveKit
// v1.14.1 (8a74bad9) uses. Changed: translated to Rust; differences D-6 (`marshal_to` errs where Go
// indexes out of range, which 8 bytes never reach), and no `NilPacket`, as a slice is never nil.

//! The VP8 payload descriptor (RFC 7741 section 4.2).

/// The longest descriptor [`Vp8Descriptor::marshal_to`] can be asked to write.
pub const MARSHAL_BUFFER_SIZE: usize = 8;

/// Go's sentinel errors, `vp8.go:22-26`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Vp8Error {
    ShortPacket,
    /// Go returns it for a `nil` payload. A Rust slice cannot be `nil`, so nothing returns it here.
    NilPacket,
    InvalidPacket,
}

impl std::fmt::Display for Vp8Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::ShortPacket => "packet is not large enough",
            Self::NilPacket => "invalid nil packet",
            Self::InvalidPacket => "invalid packet",
        })
    }
}

impl std::error::Error for Vp8Error {}

// vp8.go:45-69
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Vp8Descriptor {
    pub first_byte: u8,
    pub s: bool,

    pub i: bool,
    pub m: bool,
    /// 7 or 15 bits, picture ID
    pub picture_id: u16,

    pub l: bool,
    /// 8 bits temporal level zero index
    pub tl0_pic_idx: u8,

    // Optional Header If either of the T or K bits are set to 1,
    // the TID/Y/KEYIDX extension field MUST be present.
    pub t: bool,
    /// 2 bits temporal layer idx
    pub tid: u8,
    pub y: bool,

    pub k: bool,
    /// 5 bits of key frame idx
    pub key_idx: u8,

    pub header_size: usize,

    /// Helper to detect if current packet is a keyframe
    pub is_key_frame: bool,
}

impl Vp8Descriptor {
    // vp8.go:72-159, Unmarshal
    pub fn parse(payload: &[u8]) -> Result<Self, Vp8Error> {
        let first_byte = *payload.first().ok_or(Vp8Error::ShortPacket)?;
        let mut v = Self {
            first_byte,
            s: first_byte & 0x10 > 0,
            ..Self::default()
        };

        let mut idx = 0_usize;
        let mut next = || {
            idx = idx.saturating_add(1);
            payload.get(idx).copied().ok_or(Vp8Error::ShortPacket)
        };

        // Check for extended bit control
        if first_byte & 0x80 > 0 {
            let flags = next()?;
            v.i = flags & 0x80 > 0;
            v.l = flags & 0x40 > 0;
            v.t = flags & 0x20 > 0;
            v.k = flags & 0x10 > 0;
            if v.l && !v.t {
                return Err(Vp8Error::InvalidPacket);
            }

            if v.i {
                let byte = next()?;
                let pid = byte & 0x7f;
                // if m is 1, then Picture ID is 15 bits
                v.m = byte & 0x80 > 0;
                v.picture_id = if v.m {
                    u16::from_be_bytes([pid, next()?])
                } else {
                    u16::from(pid)
                };
            }

            if v.l {
                v.tl0_pic_idx = next()?;
            }

            if v.t || v.k {
                let byte = next()?;
                if v.t {
                    v.tid = (byte & 0xc0) >> 6;
                    v.y = (byte & 0x20) > 0;
                }
                if v.k {
                    v.key_idx = byte & 0x1f;
                }
            }
        }

        // Check is packet is a keyframe by looking at P bit in vp8 payload
        v.is_key_frame = next()? & 0x01 == 0 && v.s;
        v.header_size = idx;
        Ok(v)
    }

    // vp8.go:161-168, Marshal
    pub fn marshal(&self) -> Result<([u8; MARSHAL_BUFFER_SIZE], usize), Vp8Error> {
        let mut buf = [0; MARSHAL_BUFFER_SIZE];
        let n = self.marshal_to(&mut buf)?;
        Ok((buf, n))
    }

    // vp8.go:170-228, MarshalTo
    pub fn marshal_to(&self, buf: &mut [u8; MARSHAL_BUFFER_SIZE]) -> Result<usize, Vp8Error> {
        if buf.len() < self.header_size {
            return Err(Vp8Error::ShortPacket);
        }

        let mut idx = 0_usize;
        // At most 6 bytes are written, so the error cannot happen.
        let mut push = |byte: u8| {
            *buf.get_mut(idx).ok_or(Vp8Error::ShortPacket)? = byte;
            idx = idx.saturating_add(1);
            Ok::<(), Vp8Error>(())
        };

        if self.i || self.l || self.t || self.k {
            push(self.first_byte | 0x80)?; // X bit

            let mut xval = 0_u8;
            if self.i {
                xval |= 1 << 7;
            }
            if self.l {
                xval |= 1 << 6;
            }
            if self.t {
                xval |= 1 << 5;
            }
            if self.k {
                xval |= 1 << 4;
            }
            push(xval)?;

            if self.i {
                let [high, low] = self.picture_id.to_be_bytes();
                if self.m {
                    push(0x80 | (high & 0x7f))?;
                    push(low)?;
                } else {
                    push(low)?;
                }
            }

            if self.l {
                push(self.tl0_pic_idx)?;
            }

            if self.t || self.k {
                let mut byte = 0_u8;
                if self.t {
                    byte = self.tid.wrapping_shl(6);
                    if self.y {
                        byte |= 1 << 5;
                    }
                }
                if self.k {
                    byte |= self.key_idx & 0x1f;
                }
                push(byte)?;
            }
        } else {
            push(self.first_byte & !0x80)?; // X bit
        }

        Ok(idx)
    }
}

// helpers.go:23-33, VPxPictureIdSizeDiff
#[must_use]
pub fn vpx_picture_id_size_diff(m_bit1: bool, m_bit2: bool) -> isize {
    if m_bit1 == m_bit2 {
        return 0;
    }

    if m_bit1 { 1 } else { -1 }
}

// keyframe.go:148-155, IsVP8KeyFrame
#[must_use]
pub fn is_vp8_key_frame(payload: &[u8]) -> bool {
    Vp8Descriptor::parse(payload).is_ok_and(|vp8| vp8.is_key_frame)
}

#[cfg(test)]
#[path = "vp8_descriptor_tests.rs"]
mod tests;
