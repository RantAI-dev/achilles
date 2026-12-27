//! Our code, not a port. It answers what the receive bucket of LiveKit answers before its forwarder
//! sees a packet: `pkg/bucket/bucket.go`, `addPacket` and `set`, of `mediatransportutil`
//! (`6af81419a977`, Apache-2.0), called at `pkg/sfu/buffer/buffer_base.go:989` of LiveKit v1.14.1
//! (`8a74bad9`). A line in a comment below is of `bucket.go`. The packets themselves are not kept.
//!
//! One window belongs to one incoming stream.

/// How many numbers the window holds, the highest one included. LiveKit's bucket starts with 300
/// video packets (buffer/buffer.go:36) and may grow; this one has a fixed size.
const WINDOW: u64 = 1024;
// bucket.go:64
const HALF_RANGE: u64 = 1 << 63;

/// What the window says about one packet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Received {
    /// The first packet with this number.
    New,
    /// A packet with this number was here before: drop it.
    Copy,
    /// The number is so far behind the highest one that the window can not say whether the packet
    /// is a copy. Drop it, as LiveKit's bucket does.
    TooOld,
}

#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReceivedWindowState {
    pub highest: Option<u64>,
    pub bits: [u64; 16],
}

/// Remembers which of the last 1,024 extended sequence numbers of one incoming stream were here.
#[derive(Debug, Clone, Default)]
pub struct ReceivedWindow {
    /// `None` before the first packet.
    highest: Option<u64>,
    /// One bit per number, at the number modulo 1,024. 2^64 is a multiple of that, so a wrap of the
    /// number does not move the bits.
    bits: [u64; 16],
}

impl ReceivedWindow {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// One call per received packet, with the number before any adjustment. [`Received::Copy`] and
    /// [`Received::TooOld`] change nothing. A late packet may be older than the first one.
    #[must_use]
    pub fn receive(&mut self, ext_sequence_number: u64) -> Received {
        if let Some(highest) = self.highest {
            let ahead = ext_sequence_number.wrapping_sub(highest);
            // bucket.go:157-160, a number below the highest one, also over the wrap of the u64
            if ahead == 0 || ahead > HALF_RANGE {
                // bucket.go:252
                if highest.wrapping_sub(ext_sequence_number) >= WINDOW {
                    return Received::TooOld;
                }
                return if self.mark(ext_sequence_number) {
                    Received::New
                } else {
                    Received::Copy
                };
            }
            // bucket.go:215: the numbers jumped over are not here yet, and their places may still
            // hold older ones
            if ahead >= WINDOW {
                self.bits = [0; 16];
            } else {
                for step in 1..=ahead {
                    self.clear(highest.wrapping_add(step));
                }
            }
        }
        self.highest = Some(ext_sequence_number);
        self.mark(ext_sequence_number);
        Received::New
    }

    /// False if the number was marked before.
    fn mark(&mut self, number: u64) -> bool {
        let (word, bit) = place(number);
        self.bits.get_mut(word).is_some_and(|bits| {
            let is_new = *bits & bit == 0;
            *bits |= bit;
            is_new
        })
    }

    fn clear(&mut self, number: u64) {
        let (word, bit) = place(number);
        if let Some(bits) = self.bits.get_mut(word) {
            *bits &= !bit;
        }
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ReceivedWindowState {
        ReceivedWindowState {
            highest: self.highest,
            bits: self.bits,
        }
    }
}

/// The word of a number, from bits 6 to 9 of it, and its bit there, from bits 0 to 5.
fn place(number: u64) -> (usize, u64) {
    let [low, high, ..] = number.to_le_bytes();
    let word = (u16::from_le_bytes([low, high]) >> 6) & 0xf;
    (usize::from(word), 1_u64.wrapping_shl(u32::from(low & 0x3f)))
}

#[cfg(test)]
#[path = "received_window_tests.rs"]
mod tests;
