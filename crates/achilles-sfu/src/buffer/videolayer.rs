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

// Rust port of pkg/sfu/buffer/videolayer.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to
// Rust; differences none.

// videolayer.go:19-25
pub const INVALID_LAYER_SPATIAL: i32 = -1;
pub const INVALID_LAYER_TEMPORAL: i32 = -1;

pub const DEFAULT_MAX_LAYER_SPATIAL: i32 = 2;
pub const DEFAULT_MAX_LAYER_TEMPORAL: i32 = 3;

// videolayer.go:27-37
pub const INVALID_LAYER: VideoLayer = VideoLayer {
    spatial: INVALID_LAYER_SPATIAL,
    temporal: INVALID_LAYER_TEMPORAL,
};

pub const DEFAULT_MAX_LAYER: VideoLayer = VideoLayer {
    spatial: DEFAULT_MAX_LAYER_SPATIAL,
    temporal: DEFAULT_MAX_LAYER_TEMPORAL,
};

// videolayer.go:39-42
/// The default is Go's zero value, layer 0/0, not [`INVALID_LAYER`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct VideoLayer {
    pub spatial: i32,
    pub temporal: i32,
}

// videolayer.go:44-46, String
impl std::fmt::Display for VideoLayer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "VideoLayer{{s: {}, t: {}}}", self.spatial, self.temporal)
    }
}

impl VideoLayer {
    // videolayer.go:48-50, GreaterThan
    #[must_use]
    pub fn greater_than(self, v2: Self) -> bool {
        self.spatial > v2.spatial || (self.spatial == v2.spatial && self.temporal > v2.temporal)
    }

    // videolayer.go:52-54, SpatialGreaterThanOrEqual
    #[must_use]
    pub fn spatial_greater_than_or_equal(self, v2: Self) -> bool {
        self.spatial >= v2.spatial
    }

    // videolayer.go:56-58, IsValid
    #[must_use]
    pub fn is_valid(self) -> bool {
        self.spatial != INVALID_LAYER_SPATIAL && self.temporal != INVALID_LAYER_TEMPORAL
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layer(spatial: i32, temporal: i32) -> VideoLayer {
        VideoLayer { spatial, temporal }
    }

    #[test]
    fn the_constants_are_those_of_livekit() {
        // videolayer.go:19-37
        assert_eq!(INVALID_LAYER, layer(-1, -1));
        assert_eq!(DEFAULT_MAX_LAYER, layer(2, 3));
        assert_eq!(VideoLayer::default(), layer(0, 0));
    }

    #[test]
    fn a_layer_prints_as_livekit_prints_it() {
        // videolayer.go:45
        assert_eq!(INVALID_LAYER.to_string(), "VideoLayer{s: -1, t: -1}");
        assert_eq!(
            layer(i32::MIN, i32::MAX).to_string(),
            "VideoLayer{s: -2147483648, t: 2147483647}"
        );
    }

    #[test]
    fn layers_compare_by_spatial_then_temporal() {
        // videolayer.go:49
        assert!(layer(2, 0).greater_than(layer(1, 3)));
        assert!(layer(1, 2).greater_than(layer(1, 1)));
        assert!(!layer(1, 1).greater_than(layer(1, 1)));
        assert!(!layer(0, 3).greater_than(layer(1, 0)));
        assert!(layer(i32::MAX, 0).greater_than(layer(i32::MIN, 0)));
        // videolayer.go:53, the temporal layer is not looked at
        assert!(layer(1, 0).spatial_greater_than_or_equal(layer(1, 3)));
        assert!(layer(2, 0).spatial_greater_than_or_equal(layer(1, 3)));
        assert!(!layer(0, 3).spatial_greater_than_or_equal(layer(1, 0)));
    }

    #[test]
    fn only_minus_one_makes_a_layer_invalid() {
        // videolayer.go:57
        assert!(!INVALID_LAYER.is_valid());
        assert!(!layer(-1, 0).is_valid());
        assert!(!layer(0, -1).is_valid());
        for value in [-2, 0, 3, 100, i32::MAX, i32::MIN] {
            assert!(layer(value, value).is_valid(), "{value}");
        }
    }
}
