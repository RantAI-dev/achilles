//! VP8 and Opus for recordings, on top of the copied codecs in `vendor/`.
//!
//! What this crate adds to them: limits on what a foreign packet may ask for, a panic that ends one
//! track and not the process, groups of pictures that decode alone, and one quality rule for a file.
//! It has no thread, clock, file, environment variable or log line, and the same input gives the
//! same bytes on one machine.
//!
//! A panic is caught, so the program must be built to unwind, and another build fails. The panic
//! hook of the program still runs, and the default one writes the place and the text of the panic to
//! stderr. That text is from the source of the codec, with nothing but numbers of a packet at most.
//! A loop without end, a full stack and memory that runs out can not be caught: the caller gives
//! each job a time and a memory limit.
#![forbid(unsafe_code)]

#[cfg(not(panic = "unwind"))]
compile_error!(
    "build with unwinding: a panic in a codec could not be caught and would end the program"
);

mod guard;
mod opus_track;
mod picture;
mod size_control;
mod sound;
mod sound_encoder;
mod track;
mod video;
mod vp8_track;

pub use opus_track::OpusTrackDecoder;
pub use picture::{I420, PictureError};
pub use size_control::{GroupCost, GroupQuality, SizeControl};
pub use sound_encoder::{AudioCodec, AudioConfig, AudioEncoder};
pub use track::TrackError;
pub use video::{
    Effort, EncodeError, EncodedPicture, Group, VideoCodec, VideoConfig, VideoSettings,
    encode_group,
};
pub use vp8_track::{Decoded, VideoLimits, Vp8TrackDecoder};
