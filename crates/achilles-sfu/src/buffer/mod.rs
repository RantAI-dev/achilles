//! Port of the part of `pkg/sfu/buffer` that the layer selectors read: `videolayer.go`. The
//! received packet is [`crate::packet`].

mod videolayer;

pub use videolayer::{
    DEFAULT_MAX_LAYER, DEFAULT_MAX_LAYER_SPATIAL, DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER,
    INVALID_LAYER_SPATIAL, INVALID_LAYER_TEMPORAL, VideoLayer,
};
