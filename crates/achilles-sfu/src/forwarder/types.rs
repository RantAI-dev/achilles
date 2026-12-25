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

// Rust port of pkg/sfu/forwarder.go:73-193, 231-244 at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences: an error where Go panics (ForwardError), nothing is logged, the
// time is an argument, VP8 and Opus only (Mime, Kind).

use crate::bitrates::Bitrates;
use crate::buffer::{INVALID_LAYER, INVALID_LAYER_SPATIAL, VideoLayer};

/// The input or the state names a layer that no table has. Go panics on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardError {
    Invalid,
}

impl std::fmt::Display for ForwardError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid => f.write_str("invalid"),
        }
    }
}

impl std::error::Error for ForwardError {}

/// `webrtc.RTPCodecType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Audio,
    Video,
}

/// The part of `mime.MimeType` this crate forwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mime {
    Vp8,
    Opus,
}

/// `livekit.VideoLayer_Mode`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum VideoLayerMode {
    #[default]
    Unused,
    OneSpatialLayerPerStream,
    MultipleSpatialLayersPerStream,
    OneSpatialLayerPerStreamIncompleteRtcpSr,
}

/// The flags of `NewForwarder`. The default is what LiveKit's downtrack passes
/// (`downtrack.go:440`) with its own option for the start quality left off.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ForwarderConfig {
    pub skip_reference_ts: bool,
    pub disable_opportunistic_allocation: bool,
    pub enable_start_at_desired_quality: bool,
}

// forwarder.go:73-81
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum VideoPauseReason {
    #[default]
    None,
    Muted,
    PubMuted,
    FeedDry,
    Bandwidth,
}

// forwarder.go:102-113
/// The default is Go's zero value, not [`VIDEO_ALLOCATION_DEFAULT`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct VideoAllocation {
    pub pause_reason: VideoPauseReason,
    pub is_deficient: bool,
    pub bandwidth_requested: i64,
    pub bandwidth_delta: i64,
    pub bandwidth_needed: i64,
    pub bitrates: Bitrates,
    pub target_layer: VideoLayer,
    pub request_layer_spatial: i32,
    pub max_layer: VideoLayer,
    pub distance_to_desired: f64,
}

// forwarder.go:148-155, VideoAllocationDefault
pub const VIDEO_ALLOCATION_DEFAULT: VideoAllocation = VideoAllocation {
    pause_reason: VideoPauseReason::FeedDry, // start with no feed till feed is seen
    is_deficient: false,
    bandwidth_requested: 0,
    bandwidth_delta: 0,
    bandwidth_needed: 0,
    bitrates: [[0; 4]; 3],
    target_layer: INVALID_LAYER,
    request_layer_spatial: INVALID_LAYER_SPATIAL,
    max_layer: INVALID_LAYER,
    distance_to_desired: 0.0,
};

// forwarder.go:159-168
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoAllocationProvisional {
    pub muted: bool,
    pub pub_muted: bool,
    pub max_seen_layer: VideoLayer,
    pub available_layers: Vec<i32>,
    pub bitrates: Bitrates,
    pub max_layer: VideoLayer,
    pub current_layer: VideoLayer,
    pub allocated_layer: VideoLayer,
}

// forwarder.go:172-176
/// The default is Go's zero value, from layer 0/0 to layer 0/0.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct VideoTransition {
    pub from: VideoLayer,
    pub to: VideoLayer,
    pub bandwidth_delta: i64,
}

/// A sender report of the publisher, `livekit.RTCPSenderReportState`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SenderReport {
    pub rtp_timestamp: u32,
    pub rtp_timestamp_ext: u64,
    pub ntp_timestamp: u64,
    pub at: i64,
    pub at_adjusted: i64,
    pub packets: u32,
    pub octets: u64,
}

// forwarder.go:231-235, refInfo
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RefInfo {
    pub sender_report: Option<SenderReport>,
    pub ts_offset: u64,
    pub is_ts_offset_valid: bool,
}
