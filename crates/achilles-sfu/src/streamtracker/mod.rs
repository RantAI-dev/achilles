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

// Rust port of pkg/sfu/streamtracker/interfaces.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and see the table below.

//! Says per simulcast layer whether packets really arrive, and at which bitrate.
//!
//! Go has an interface `StreamTrackerImpl` (`:46-55`) with a packet and a frame tracker behind it.
//! Only the packet tracker is ported, so [`StreamTracker`] holds a [`StreamTrackerPacket`] and there
//! is no trait. The interface `StreamTrackerWorker` (`:57-66`) is left out too: its two users in Go
//! are `StreamTracker` and the tracker of the dependency descriptor, which is not ported.
//!
//! `streamtracker_frame.go` and `streamtracker_dd.go` are left out: the frame tracker is not the
//! default tracker type, and the dependency descriptor is not negotiated.

mod packet;
#[allow(
    clippy::module_inception,
    reason = "one module per Go file, and the Go file has the name of its folder"
)]
mod streamtracker;

pub use packet::{
    StreamTrackerPacket, StreamTrackerPacketConfig, StreamTrackerPacketState,
    default_stream_tracker_packet_config_screenshare, default_stream_tracker_packet_config_video,
};
pub use streamtracker::{
    Counters, StreamStatus, StreamTracker, StreamTrackerParams, StreamTrackerState, TrackerCall,
    TrackerEvent,
};

// interfaces.go:24-35, :39-43
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StreamStatusChange {
    #[default]
    None,
    Stopped,
    Active,
}

impl std::fmt::Display for StreamStatusChange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::None => "none",
            Self::Stopped => "stopped",
            Self::Active => "active",
        })
    }
}
