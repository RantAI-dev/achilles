//! The bitrate table of a video: one number per spatial and temporal layer, in bits per second,
//! and 0 for a layer that is not there. `type Bitrates` of `pkg/sfu/receiver_base.go:87` in LiveKit
//! v1.14.1 (`8a74bad9`, Apache-2.0).

/// `[spatial][temporal]`, sized by `DEFAULT_MAX_LAYER_SPATIAL + 1` and
/// `DEFAULT_MAX_LAYER_TEMPORAL + 1` of [`crate::buffer`].
pub type Bitrates = [[i64; 4]; 3];
