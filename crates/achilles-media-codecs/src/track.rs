//! What can go wrong with a track that came from outside.

use std::fmt;

use crate::guard::Panicked;

/// Why a packet gave no picture or sound.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum TrackError {
    /// The frame needs one that is missing. Keep the last picture and go on.
    NeedsKeyframe,
    /// The packet is broken. Keep the last picture and go on.
    Damaged,
    /// Over the limits of the track, or an Opus packet longer than the format allows.
    TooLarge,
    /// A part of the format, or a length of a hole, that this track can not handle.
    Unsupported,
    /// The codec panicked. This and every later call answers `Ended`.
    Ended,
}

impl fmt::Display for TrackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NeedsKeyframe => "the track waits for a keyframe",
            Self::Damaged => "the packet is damaged",
            Self::TooLarge => "the packet is over the limits of the track",
            Self::Unsupported => "the track does not support this",
            Self::Ended => "the track has ended",
        })
    }
}

impl std::error::Error for TrackError {}

impl From<Panicked> for TrackError {
    fn from(_: Panicked) -> Self {
        Self::Ended
    }
}
