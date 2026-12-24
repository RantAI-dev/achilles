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

// Rust port of pkg/sfu/streamallocator/streamallocator.go:81-97 and 132-149 at LiveKit v1.14.1
// (8a74bad9). Changed: translated to Rust; differences none.

//! What waits in the allocator's queue.

use super::engine::TrackId;
use crate::bwe::CongestionStateChange;
use crate::ccutils::prober::{ProbeClusterId, ProbeClusterInfo};

// streamallocator.go:81-97, streamAllocatorSignal, with the field of `Event` (:132-149) that Go sets
// for it. Its FEEDBACK is left out, see the head of the module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    AllocateTrack(TrackId),
    AllocateAllTracks,
    AdjustState,
    /// The estimate, in bits per second. Go's `channelCapacity`.
    Estimate(i64),
    PeriodicPing,
    ProbeClusterSwitch(ProbeClusterInfo),
    /// Go's `probeBytesToSend`.
    SendProbe(i64),
    PacerProbeObserverClusterComplete(ProbeClusterId),
    Resume(TrackId),
    SetAllowPause(bool),
    /// Bits per second.
    SetChannelCapacity(i64),
    CongestionStateChange(CongestionStateChange),
}
