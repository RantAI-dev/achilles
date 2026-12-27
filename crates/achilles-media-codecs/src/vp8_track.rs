//! One VP8 track from outside, frame by frame.

use vp8_decoder::{DecodeError, Decoder, frame_info};

use crate::guard::Contained;
use crate::picture::{I420, OwnPicture};
use crate::track::TrackError;

/// The most that one frame of a track may ask for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoLimits {
    pub max_frame_bytes: usize,
    pub max_pixels: u32,
}

impl Default for VideoLimits {
    fn default() -> Self {
        Self {
            max_frame_bytes: 4 << 20,
            max_pixels: 4096 * 2304,
        }
    }
}

/// What a valid frame gives.
#[derive(Debug, Clone, Copy)]
pub enum Decoded<'a> {
    Shown(I420<'a>),
    /// Later frames need it, and nobody sees it.
    Hidden,
}

/// Decodes one track. After any error but `Ended` it waits for the next keyframe.
///
/// VP8 has no checksum, so a frame after a loss can decode without an error and look wrong. The
/// caller says so with [`lost`](Self::lost).
pub struct Vp8TrackDecoder {
    decoder: Contained<Decoder>,
    limits: VideoLimits,
    needs_keyframe: bool,
    // A copy, because the decoder can not lend its own buffer and be dropped at a panic.
    picture: OwnPicture,
}

impl Vp8TrackDecoder {
    pub fn new(limits: VideoLimits) -> Self {
        let decoder = Contained::made(|| {
            let mut decoder = Decoder::new();
            decoder.set_max_pixels(limits.max_pixels.into());
            decoder
        });
        Self {
            decoder,
            limits,
            needs_keyframe: true,
            picture: OwnPicture::default(),
        }
    }

    /// Takes one whole VP8 frame, without the RTP descriptor.
    pub fn decode(&mut self, frame: &[u8]) -> Result<Decoded<'_>, TrackError> {
        match self.decode_frame(frame) {
            Ok(true) => Ok(Decoded::Shown(self.picture.lend())),
            Ok(false) => Ok(Decoded::Hidden),
            Err(error) => {
                self.needs_keyframe = true;
                Err(error)
            }
        }
    }

    /// A frame is missing before the next one, so only a keyframe can go on.
    pub fn lost(&mut self) {
        self.needs_keyframe = true;
    }

    /// Whether the frame is shown. The picture is then in `self.picture`.
    fn decode_frame(&mut self, frame: &[u8]) -> Result<bool, TrackError> {
        let info = self.decoder.call(|_| frame_info(frame))?;
        if frame.len() > self.limits.max_frame_bytes {
            return Err(TrackError::TooLarge);
        }
        let info = info.map_err(track_error)?;
        // Before any memory is taken for the size that the header names.
        if let Some(size) = info.dimensions
            && u32::from(size.width) * u32::from(size.height) > self.limits.max_pixels
        {
            return Err(TrackError::TooLarge);
        }
        if self.needs_keyframe && !info.keyframe {
            return Err(TrackError::NeedsKeyframe);
        }
        let own = &mut self.picture;
        let shown = self.decoder.call(|decoder| -> Result<bool, TrackError> {
            let Some(p) = decoder.decode(frame).map_err(track_error)? else {
                return Ok(false);
            };
            let shown = I420::new(p.width, p.height, p.y, p.u, p.v, p.y_stride, p.uv_stride)
                .map_err(|_| TrackError::Damaged)?;
            own.copy_from(&shown);
            Ok(true)
        })??;
        self.needs_keyframe = false;
        Ok(shown)
    }
}

fn track_error(error: DecodeError) -> TrackError {
    match error {
        DecodeError::NeedKeyframe => TrackError::NeedsKeyframe,
        DecodeError::Unsupported(_) => TrackError::Unsupported,
        _ => TrackError::Damaged,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use vp8_encoder::{Encoder, EncoderConfig, Picture};

    use super::*;
    use crate::guard::forced;

    fn keyframe(width: u32, height: u32) -> Vec<u8> {
        let grey = vec![128; (width * height * 3 / 2) as usize];
        let mut encoder = Encoder::new(EncoderConfig::new(width, height, 25, 500_000)).unwrap();
        let picture = Picture::from_i420(&grey, width, height).unwrap();
        encoder.encode(&picture, false).unwrap().unwrap().data
    }

    #[test]
    fn a_frame_over_the_pixel_limit_takes_no_memory() {
        let limits = VideoLimits {
            max_pixels: 64 * 48,
            ..VideoLimits::default()
        };
        let mut track = Vp8TrackDecoder::new(limits);
        // The header alone is enough to refuse it: the frame is also cut short, which is `Damaged`.
        let header = keyframe(64, 50).into_iter().take(10).collect::<Vec<_>>();
        assert_eq!(track.decode(&header).unwrap_err(), TrackError::TooLarge);
        assert_eq!(
            track.decode(&keyframe(64, 50)).unwrap_err(),
            TrackError::TooLarge
        );
        // The decoder knows a size as soon as it has buffers.
        assert_eq!(track.decoder.get().unwrap().dimensions(), None);
        assert!(matches!(
            track.decode(&keyframe(64, 48)),
            Ok(Decoded::Shown(_))
        ));
    }

    #[test]
    fn a_panic_while_the_decoder_is_made_ends_the_track() {
        forced::panic_after(0);
        let mut track = Vp8TrackDecoder::new(VideoLimits::default());
        assert!(track.decoder.get().is_none());
        assert_eq!(
            track.decode(&keyframe(64, 48)).unwrap_err(),
            TrackError::Ended
        );
    }

    #[test]
    fn a_panic_ends_one_track_and_not_the_other() {
        let frame = keyframe(64, 48);
        let mut calls = 0;
        loop {
            let mut broken = Vp8TrackDecoder::new(VideoLimits::default());
            let mut other = Vp8TrackDecoder::new(VideoLimits::default());
            other.decode(&frame).unwrap();
            forced::panic_after(calls);
            let result = broken.decode(&frame).map(|_| ());
            if forced::cancel() {
                assert_eq!(result, Ok(()));
                break;
            }
            assert_eq!(result, Err(TrackError::Ended), "call {calls}");
            assert!(broken.decoder.get().is_none());
            broken.lost();
            assert_eq!(broken.decode(&frame).unwrap_err(), TrackError::Ended);
            assert_eq!(broken.decode(&[]).unwrap_err(), TrackError::Ended);
            assert!(matches!(other.decode(&frame), Ok(Decoded::Shown(_))));
            calls += 1;
        }
        assert_eq!(calls, 2);
    }
}
