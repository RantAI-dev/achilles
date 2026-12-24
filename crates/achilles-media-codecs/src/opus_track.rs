//! One Opus track from outside, packet by packet.

use opus_pure::{Error, OpusDecoder, Repacketizer, packet};

use crate::guard::{Contained, guarded};
use crate::sound::{CHANNELS, RATE, clean};
use crate::track::TrackError;

/// 48 frames of 1,275 bytes, each with two bytes for its length, and two bytes of header. Padding
/// could make a packet longer, and no sender needs that.
const MAX_PACKET_BYTES: usize = 48 * (1275 + 2) + 2;
/// Per channel: 120 ms, the most that one packet holds.
const MAX_SAMPLES: usize = packet::MAX_PACKET_SAMPLES;
/// Per channel: 2.5 ms, the shortest frame. The codec conceals only whole steps of it.
const STEP: usize = 120;
/// Sound at full scale comes back slightly over 1.0, and the mixer still turns it down. 2.0 leaves
/// 6 dB for that. It is also where the 16 bit output of the codec cuts, before its soft clipping.
const LIMIT: f32 = 2.0;

/// Decodes one track to 48 kHz stereo, interleaved. After any error but `Ended` it goes on with the
/// next packet, and `out` is as it was.
pub struct OpusTrackDecoder {
    decoder: Contained<Box<OpusDecoder>>,
}

impl OpusTrackDecoder {
    pub fn new() -> Result<Self, TrackError> {
        let decoder =
            guarded(|| OpusDecoder::new(RATE, CHANNELS))?.map_err(|_| TrackError::Unsupported)?;
        Ok(Self {
            decoder: Contained::new(Box::new(decoder)),
        })
    }

    /// Appends the sound of one packet and returns its length per channel, at most 5,760.
    pub fn decode(&mut self, packet: &[u8], out: &mut Vec<f32>) -> Result<usize, TrackError> {
        self.append(out, |decoder, pcm| {
            if packet.len() > MAX_PACKET_BYTES {
                return Err(TrackError::TooLarge);
            }
            let sizes = frame_sizes(packet).map_err(damaged)?;
            if sizes.iter().any(|&size| size > 1) {
                return decoder.decode(packet, MAX_SAMPLES, pcm).map_err(damaged);
            }
            // A sender in a pause sends frames of 0 or 1 byte. They hold no sound, and the standard
            // wants the pause filled as a loss is.
            let samples = packet::samples(packet, RATE).map_err(damaged)?;
            decoder.decode(&[], samples, pcm).map_err(damaged)
        })
    }

    /// Fills a hole of `samples` per channel: a multiple of 120, at most 5,760. For such a length it
    /// appends exactly that many or answers `Ended`. What the codec can not conceal is silence.
    pub fn conceal(&mut self, samples: usize, out: &mut Vec<f32>) -> Result<usize, TrackError> {
        self.recover(&[], samples, out)
    }

    /// Fills a hole from the spare copy in the packet that came after it. Without a copy that can be
    /// used it is `conceal`. The same rules hold for `samples` and for what is appended.
    pub fn recover(
        &mut self,
        next_packet: &[u8],
        samples: usize,
        out: &mut Vec<f32>,
    ) -> Result<usize, TrackError> {
        self.append(out, |decoder, pcm| {
            if samples > MAX_SAMPLES || !samples.is_multiple_of(STEP) {
                return Err(TrackError::Unsupported);
            }
            if samples == 0 {
                return Ok(0);
            }
            // The copy is in the first frame.
            let has_first = next_packet.len() <= MAX_PACKET_BYTES
                && frame_sizes(next_packet).is_ok_and(|s| s.first().is_some_and(|&size| size > 1));
            // The codec fails for some lengths, and an answer that is too short would move the
            // sound against the picture, so the hole is always filled.
            let full = |filled: Result<usize, Error>| matches!(filled, Ok(n) if n == samples);
            if has_first && full(decoder.decode_fec(next_packet, samples, pcm)) {
                return Ok(samples);
            }
            if !full(decoder.decode(&[], samples, pcm)) {
                pcm.get_mut(..samples * CHANNELS)
                    .unwrap_or_default()
                    .fill(0.0);
            }
            Ok(samples)
        })
    }

    /// Gives `fill` room for the longest packet and keeps what it reports.
    fn append(
        &mut self,
        out: &mut Vec<f32>,
        fill: impl FnOnce(&mut OpusDecoder, &mut [f32]) -> Result<usize, TrackError>,
    ) -> Result<usize, TrackError> {
        let start = out.len();
        out.resize(start + MAX_SAMPLES * CHANNELS, 0.0);
        let room = out.get_mut(start..).unwrap_or_default();
        let result = self
            .decoder
            .call(|decoder| fill(decoder, room))
            .map_err(TrackError::from)
            .flatten();
        out.truncate(start + result.unwrap_or(0) * CHANNELS);
        clean(out.get_mut(start..).unwrap_or_default(), LIMIT);
        result
    }
}

/// The bytes of each frame in a packet, without padding.
fn frame_sizes(packet: &[u8]) -> Result<Vec<usize>, Error> {
    let mut frames = Repacketizer::new();
    frames.cat(packet)?;
    // A packet of one frame is one byte of header and the frame.
    (0..frames.nb_frames())
        .map(|i| Ok(frames.out_range(i, i + 1)?.len() - 1))
        .collect()
}

fn damaged(_: Error) -> TrackError {
    TrackError::Damaged
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::guard::forced;

    /// 20 ms of CELT, stereo, over the full band.
    const HEADER: u8 = 31 << 3 | 4;

    #[test]
    fn frame_sizes_leave_out_header_and_padding() {
        assert_eq!(frame_sizes(&[HEADER]).unwrap(), [0]);
        assert_eq!(frame_sizes(&[HEADER | 1, 7, 7]).unwrap(), [1, 1]);
        assert_eq!(frame_sizes(&[HEADER | 2, 0, 7, 7]).unwrap(), [0, 2]);
        // Three frames of one byte, with four bytes of padding and the byte that counts them.
        assert_eq!(
            frame_sizes(&[HEADER | 3, 0x43, 4, 7, 7, 7, 0, 0, 0, 0]).unwrap(),
            [1, 1, 1]
        );
        assert!(frame_sizes(&[]).is_err());
        assert!(frame_sizes(&[HEADER | 1, 7]).is_err());
    }

    #[test]
    fn a_panic_ends_one_track_and_not_the_other() {
        type Call = fn(&mut OpusTrackDecoder, &mut Vec<f32>) -> Result<usize, TrackError>;
        let packet: Call = |t, out| t.decode(&[HEADER, 1, 2, 3, 4, 5, 6, 7, 8], out);
        let conceal: Call = |t, out| t.conceal(960, out);
        let recover: Call = |t, out| t.recover(&[HEADER, 1, 2, 3], 960, out);
        for call in [packet, conceal, recover] {
            let (mut broken, mut other) = (
                OpusTrackDecoder::new().unwrap(),
                OpusTrackDecoder::new().unwrap(),
            );
            let mut out = vec![0.5; 2];
            forced::panic_after(0);
            assert_eq!(call(&mut broken, &mut out), Err(TrackError::Ended));
            assert!(broken.decoder.get().is_none());
            for later in [packet, conceal, recover, |t, out| t.decode(&[], out)] {
                assert_eq!(later(&mut broken, &mut out), Err(TrackError::Ended));
            }
            assert_eq!(out, [0.5; 2]);
            assert_eq!(call(&mut other, &mut out), Ok(960));
            assert_eq!(out.len(), 2 + 960 * 2);
        }
    }
}
