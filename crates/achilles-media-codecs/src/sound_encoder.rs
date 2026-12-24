//! The mixed sound of a recording: one encoder for the whole file, in order.

use opus_pure::{Application, MAX_PACKET_BYTES, OpusEncoder};

use crate::guard::{Contained, guarded};
use crate::sound::{CHANNELS, RATE, clean};
use crate::video::EncodeError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum AudioCodec {
    Opus,
}

/// What the container has to know.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum AudioConfig {
    /// `OpusHead`: 2 channels, and `delay_samples` as the pre-skip.
    Opus,
}

/// Per channel: 20 ms.
const PACKET_SAMPLES: usize = 960;

/// Encodes 48 kHz stereo, interleaved.
pub struct AudioEncoder {
    encoder: Contained<Box<OpusEncoder>>,
    /// Samples that do not fill a packet yet.
    pending: Vec<f32>,
    /// Per channel.
    delay: usize,
    has_input: bool,
}

impl AudioEncoder {
    /// From 6,000 to 510,000 bits per second, the range of Opus.
    pub fn new(codec: AudioCodec, bits_per_second: u32) -> Result<Self, EncodeError> {
        let AudioCodec::Opus = codec;
        let bitrate = i32::try_from(bits_per_second).map_err(|_| EncodeError::Settings)?;
        if !(6_000..=510_000).contains(&bitrate) {
            return Err(EncodeError::Settings);
        }
        let (encoder, delay) = guarded(|| {
            let mut encoder = OpusEncoder::new(RATE, CHANNELS, Application::Audio)?;
            encoder.bitrate_bps = bitrate;
            // The packets of a pause would be holes that the reader of the file has to fill.
            encoder.use_dtx = false;
            let delay = encoder.lookahead();
            Ok::<_, opus_pure::Error>((encoder, delay))
        })?
        .map_err(|_| EncodeError::Failed)?;
        Ok(Self {
            encoder: Contained::new(Box::new(encoder)),
            pending: Vec::new(),
            delay,
            has_input: false,
        })
    }

    /// Takes any length that is whole stereo samples and appends the packets that are ready.
    /// Samples that are not finite become 0, the others are limited to -1..1.
    pub fn push(&mut self, pcm: &[f32], out: &mut Vec<Vec<u8>>) -> Result<(), EncodeError> {
        let pending = &mut self.pending;
        self.encoder.call(|encoder| {
            if !pcm.len().is_multiple_of(CHANNELS) {
                return Err(EncodeError::Settings);
            }
            let start = pending.len();
            pending.extend_from_slice(pcm);
            clean(pending.get_mut(start..).unwrap_or_default(), 1.0);
            encode_whole_packets(encoder, pending, out)
        })??;
        self.has_input |= !pcm.is_empty();
        Ok(())
    }

    /// Pads with silence until the last sample is through the encoder, and gives the last packets.
    /// Without any sound there are none.
    pub fn finish(mut self, out: &mut Vec<Vec<u8>>) -> Result<(), EncodeError> {
        let (pending, delay, has_input) = (&mut self.pending, self.delay, self.has_input);
        self.encoder.call(|encoder| {
            if has_input {
                let samples = (pending.len() / CHANNELS + delay).next_multiple_of(PACKET_SAMPLES);
                pending.resize(samples * CHANNELS, 0.0);
            }
            encode_whole_packets(encoder, pending, out)
        })?
    }

    /// Per channel.
    pub fn samples_per_packet(&self) -> u32 {
        PACKET_SAMPLES as u32
    }

    /// Samples per channel at the start of the decoded stream that are not ours. In WebM they are
    /// the `CodecDelay`.
    pub fn delay_samples(&self) -> u32 {
        self.delay as u32
    }

    pub fn config(&self) -> AudioConfig {
        AudioConfig::Opus
    }
}

fn encode_whole_packets(
    encoder: &mut OpusEncoder,
    pending: &mut Vec<f32>,
    out: &mut Vec<Vec<u8>>,
) -> Result<(), EncodeError> {
    let mut packet = [0; MAX_PACKET_BYTES];
    let mut used = 0;
    // `encode` takes the samples of exactly one packet.
    for input in pending.chunks_exact(PACKET_SAMPLES * CHANNELS) {
        let bytes = encoder
            .encode(input, PACKET_SAMPLES, &mut packet)
            .map_err(|_| EncodeError::Failed)?;
        out.push(packet.iter().take(bytes).copied().collect());
        used += input.len();
    }
    pending.drain(..used);
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::guard::forced;

    #[test]
    fn a_panic_ends_the_encoder() {
        let mut encoder = AudioEncoder::new(AudioCodec::Opus, 96_000).unwrap();
        let mut out = Vec::new();
        encoder.push(&[0.1; 960 * 2], &mut out).unwrap();
        forced::panic_after(0);
        assert_eq!(
            encoder.push(&[0.1; 960 * 2], &mut out),
            Err(EncodeError::Panicked)
        );
        assert!(encoder.encoder.get().is_none());
        assert_eq!(encoder.push(&[], &mut out), Err(EncodeError::Panicked));
        assert_eq!(encoder.push(&[0.1], &mut out), Err(EncodeError::Panicked));
        assert_eq!(encoder.finish(&mut out), Err(EncodeError::Panicked));
        assert_eq!(out.len(), 1);
        forced::panic_after(0);
        let made = AudioEncoder::new(AudioCodec::Opus, 96_000);
        assert_eq!(made.err(), Some(EncodeError::Panicked));
    }
}
