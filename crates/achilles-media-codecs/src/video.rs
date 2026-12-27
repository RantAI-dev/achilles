//! Closed groups of pictures: a fresh encoder for each, so a group needs nothing from another.

use std::fmt;

use vp8_encoder::{Encoder, EncoderConfig, Picture};

use crate::guard::{Panicked, guarded};
use crate::picture::I420;
use crate::size_control::{GroupCost, GroupQuality};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum VideoCodec {
    Vp8,
}

/// How much work goes into a group. The VP8 encoder has one speed, so for VP8 both are the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effort {
    Fast,
    Balanced,
}

/// The same for every group of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoSettings {
    pub codec: VideoCodec,
    /// Even, and so is `height`.
    pub width: u32,
    pub height: u32,
    pub pictures_per_second: u32,
    /// The most pictures in one group. The last group of a file may have fewer.
    pub group_len: u32,
    pub effort: Effort,
    pub target_bits_per_second: u32,
}

/// VP8 has 14 bits for a side.
const MAX_SIDE: u32 = 16_383;
/// As many as a track may bring in by default.
const MAX_PIXELS: u32 = 4096 * 2304;
/// The ceiling above which the encoder leaves pictures out, in targets. A dense slide after a still
/// one is far over the target for a moment and must not be left out.
const PEAK: u32 = 20;

impl VideoSettings {
    pub fn check(&self) -> Result<(), EncodeError> {
        let side = |n: u32| (1..=MAX_SIDE).contains(&n) && n.is_multiple_of(2);
        let fits = side(self.width) && side(self.height) && self.width * self.height <= MAX_PIXELS;
        let runs = self.pictures_per_second > 0 && self.group_len > 0;
        if fits && runs && self.target_bits_per_second > 0 {
            Ok(())
        } else {
            Err(EncodeError::Settings)
        }
    }
}

/// Why nothing was encoded. Any of them ends the job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum EncodeError {
    /// The settings can not be used, or the sound is not whole stereo samples.
    Settings,
    /// No picture, more than a group holds, or one of another size.
    Picture,
    Failed,
    /// The codec panicked.
    Panicked,
}

impl fmt::Display for EncodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Settings => "the settings can not be used",
            Self::Picture => "the pictures do not fit the settings",
            Self::Failed => "the encoder failed",
            Self::Panicked => "the encoder panicked",
        })
    }
}

impl std::error::Error for EncodeError {}

impl From<Panicked> for EncodeError {
    fn from(_: Panicked) -> Self {
        Self::Panicked
    }
}

/// What the container has to know. It is the same for every group of a file.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum VideoConfig {
    Vp8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedPicture {
    /// Position in the slice given to [`encode_group`]. A position can be missing: the encoder left
    /// that picture out, and the one before it stays on screen. Position 0 is always there.
    pub index: u32,
    pub keyframe: bool,
    /// Ready for the container: one VP8 frame.
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Group {
    pub config: VideoConfig,
    pub pictures: Vec<EncodedPicture>,
    pub cost: GroupCost,
}

/// Encodes one closed group. It starts with a keyframe and decodes without any other group.
pub fn encode_group(
    settings: &VideoSettings,
    quality: GroupQuality,
    pictures: &[I420<'_>],
) -> Result<Group, EncodeError> {
    settings.check()?;
    let same_size = |p: &I420<'_>| p.width() == settings.width && p.height() == settings.height;
    if pictures.is_empty()
        || pictures.len() > settings.group_len as usize
        || !pictures.iter().all(same_size)
    {
        return Err(EncodeError::Picture);
    }
    let encoded = match settings.codec {
        VideoCodec::Vp8 => guarded(|| encode_vp8(settings, quality, pictures))??,
    };
    Ok(Group {
        config: VideoConfig::Vp8,
        pictures: encoded,
        cost: GroupCost { quality },
    })
}

fn encode_vp8(
    settings: &VideoSettings,
    quality: GroupQuality,
    pictures: &[I420<'_>],
) -> Result<Vec<EncodedPicture>, EncodeError> {
    let bits = quality.bits_per_second;
    let mut config = EncoderConfig::new(
        settings.width,
        settings.height,
        settings.pictures_per_second,
        bits,
    );
    config.max_bitrate_bps = bits.saturating_mul(PEAK);
    let mut encoder = Encoder::new(config).map_err(encode_error)?;
    let mut encoded = Vec::with_capacity(pictures.len());
    for (index, p) in (0..).zip(pictures) {
        let picture = Picture {
            width: p.width(),
            height: p.height(),
            y: p.y(),
            u: p.u(),
            v: p.v(),
            y_stride: p.y_stride(),
            uv_stride: p.uv_stride(),
        };
        if let Some(frame) = encoder.encode(&picture, false).map_err(encode_error)? {
            encoded.push(EncodedPicture {
                index,
                keyframe: frame.keyframe,
                data: frame.data,
            });
        }
    }
    if encoded
        .first()
        .is_some_and(|first| first.index == 0 && first.keyframe)
    {
        Ok(encoded)
    } else {
        Err(EncodeError::Failed)
    }
}

fn encode_error(error: vp8_encoder::EncodeError) -> EncodeError {
    use vp8_encoder::EncodeError as Vp8;
    match error {
        Vp8::InvalidConfig(_) => EncodeError::Settings,
        Vp8::SizeMismatch { .. } | Vp8::InvalidPicture => EncodeError::Picture,
        _ => EncodeError::Failed,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::guard::forced;

    #[test]
    fn a_panic_fails_the_group_and_not_the_next_one() {
        let settings = VideoSettings {
            codec: VideoCodec::Vp8,
            width: 32,
            height: 32,
            pictures_per_second: 25,
            group_len: 50,
            effort: Effort::Balanced,
            target_bits_per_second: 200_000,
        };
        let grey = vec![128; 32 * 32];
        let picture = I420::new(32, 32, &grey, &grey, &grey, 32, 16).unwrap();
        let encode = || encode_group(&settings, GroupQuality::initial(&settings), &[picture]);
        forced::panic_after(0);
        assert_eq!(encode(), Err(EncodeError::Panicked));
        assert!(encode().is_ok());
    }
}
