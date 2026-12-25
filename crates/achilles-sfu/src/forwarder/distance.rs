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

// Rust port of pkg/sfu/forwarder.go:2524-2641 at LiveKit v1.14.1 (8a74bad9). Changed: translated
// to Rust; differences: an error where Go panics.

use super::ForwardError;
use crate::bitrates::Bitrates;
use crate::buffer::{INVALID_LAYER_SPATIAL, INVALID_LAYER_TEMPORAL, VideoLayer};

/// Go's `brs[spatial][temporal]`, with an error where Go panics.
pub(super) fn bitrate_at(brs: &Bitrates, spatial: i32, temporal: i32) -> Result<i64, ForwardError> {
    usize::try_from(spatial)
        .ok()
        .and_then(|spatial| brs.get(spatial))
        .zip(usize::try_from(temporal).ok())
        .and_then(|(layer, temporal)| layer.get(temporal))
        .copied()
        .ok_or(ForwardError::Invalid)
}

// forwarder.go:2524-2545
pub(super) fn get_optimal_bandwidth_needed(
    muted: bool,
    pub_muted: bool,
    max_published_layer: i32,
    brs: &Bitrates,
    max_layer: VideoLayer,
) -> Result<i64, ForwardError> {
    if muted || pub_muted || max_published_layer == INVALID_LAYER_SPATIAL {
        return Ok(0);
    }

    for i in (0..=max_layer.spatial).rev() {
        for j in (0..=max_layer.temporal).rev() {
            let bitrate = bitrate_at(brs, i, j)?;
            if bitrate == 0 {
                continue;
            }

            return Ok(bitrate);
        }
    }

    // could be 0 due to either
    //   1. publisher has stopped all layers ==> feed dry.
    //   2. stream tracker has declared all layers stopped, functionally same as above.
    //      But, listed differently as this could be a mis-detection.
    //   3. Bitrate measurement is pending.
    Ok(0)
}

// forwarder.go:2547-2553
pub(super) fn get_bandwidth_needed(
    brs: &Bitrates,
    layer: VideoLayer,
    fallback: i64,
) -> Result<i64, ForwardError> {
    if layer.is_valid() {
        let bitrate = bitrate_at(brs, layer.spatial, layer.temporal)?;
        if bitrate > 0 {
            return Ok(bitrate);
        }
    }

    Ok(fallback)
}

// forwarder.go:2555-2641
pub(super) fn get_distance_to_desired(
    muted: bool,
    pub_muted: bool,
    max_seen_layer: VideoLayer,
    available_layers: &[i32],
    brs: &Bitrates,
    target_layer: VideoLayer,
    max_layer: VideoLayer,
) -> Result<f64, ForwardError> {
    if muted || pub_muted || !max_seen_layer.is_valid() || !max_layer.is_valid() {
        return Ok(0.0);
    }

    let mut adjusted_max_layer = max_layer;

    let mut max_available_spatial = INVALID_LAYER_SPATIAL;
    let mut max_available_temporal = INVALID_LAYER_TEMPORAL;

    // max available spatial is min(subscribedMax, publishedMax, availableMax)
    // subscribedMax = subscriber requested max spatial layer
    // publishedMax = max spatial layer ever published
    // availableMax = based on bit rate measurement, available max spatial layer
    for (s, layer) in (0i32..).zip(brs) {
        if layer.iter().any(|bitrate| *bitrate != 0) {
            max_available_spatial = s;
        }
    }

    // before bit rate measurement is available, stream tracker could declare layer seen, account for that
    for &layer in available_layers {
        if layer > max_available_spatial {
            max_available_spatial = layer;
            max_available_temporal = max_seen_layer.temporal; // till bit rate measurement is available, assume max seen as temporal
        }
    }

    if max_available_spatial < adjusted_max_layer.spatial {
        adjusted_max_layer.spatial = max_available_spatial;
    }

    if max_seen_layer.spatial < adjusted_max_layer.spatial {
        adjusted_max_layer.spatial = max_seen_layer.spatial;
    }

    // max available temporal is min(subscribedMax, temporalLayerSeenMax, availableMax)
    // subscribedMax = subscriber requested max temporal layer
    // temporalLayerSeenMax = max temporal layer ever published/seen
    // availableMax = based on bit rate measurement, available max temporal in the adjusted max spatial layer
    if adjusted_max_layer.spatial != INVALID_LAYER_SPATIAL {
        let layer = usize::try_from(adjusted_max_layer.spatial)
            .ok()
            .and_then(|spatial| brs.get(spatial))
            .ok_or(ForwardError::Invalid)?;
        for (t, bitrate) in (0i32..).zip(layer) {
            if *bitrate != 0 {
                max_available_temporal = t;
            }
        }
    }
    if max_available_temporal < adjusted_max_layer.temporal {
        adjusted_max_layer.temporal = max_available_temporal;
    }

    if max_seen_layer.temporal < adjusted_max_layer.temporal {
        adjusted_max_layer.temporal = max_seen_layer.temporal;
    }

    if !adjusted_max_layer.is_valid() {
        adjusted_max_layer = VideoLayer {
            spatial: 0,
            temporal: 0,
        };
    }

    // adjust target layers if they are invalid, i. e. not streaming
    let mut adjusted_target_layer = target_layer;
    if !target_layer.is_valid() {
        adjusted_target_layer = VideoLayer {
            spatial: 0,
            temporal: 0,
        };
    }

    // never 0, a temporal layer of -1 returned above
    let temporal_layers = max_seen_layer.temporal.wrapping_add(1);
    let mut distance = adjusted_max_layer
        .spatial
        .wrapping_sub(adjusted_target_layer.spatial)
        .wrapping_mul(temporal_layers)
        .wrapping_add(
            adjusted_max_layer
                .temporal
                .wrapping_sub(adjusted_target_layer.temporal),
        );
    if !target_layer.is_valid() {
        distance = distance.wrapping_add(temporal_layers);
    }

    Ok(f64::from(distance) / f64::from(temporal_layers))
}
