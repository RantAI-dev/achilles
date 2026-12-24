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
// Rust port of pkg/sfu/bwe/bwe.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and see the table below.

//! What the estimators of a subscriber's bandwidth share.
//!
//! Go has an interface `BWE` (`:80-115`) with two estimators behind it. Only the one that reads REMB
//! is ported, so its methods live on [`remotebwe::RemoteBwe`] and there is no trait:
//!
//! | Go | Here |
//! |---|---|
//! | `Type` | `RemoteBwe::bwe_type`, `type` is a Rust keyword |
//! | `SetBWEListener` | left out, `handle_remb` returns the call as a [`CongestionStateChange`] |
//! | `Reset` | `RemoteBwe::reset` |
//! | `HandleREMB` | `RemoteBwe::handle_remb` |
//! | `RecordPacketSendAndGetSequenceNumber`, `HandleTWCCFeedback` | left out, only the other estimator uses them |
//! | `UpdateRTT` | `RemoteBwe::update_rtt` |
//! | `CongestionState` | `RemoteBwe::congestion_state` |
//! | `CanProbe` | `RemoteBwe::can_probe` |
//! | `ProbeDuration` | `RemoteBwe::probe_duration` |
//! | `ProbeClusterStarting`, `ProbeClusterDone` | `RemoteBwe::probe_cluster_starting`, `probe_cluster_done` |
//! | `ProbeClusterIsGoalReached` | `RemoteBwe::probe_cluster_is_goal_reached` |
//! | `ProbeClusterFinalize` | `RemoteBwe::probe_cluster_finalize`, `None` for Go's `false` |
//!
//! `BWEType.String` (`:42-53`) and `CongestionState.String` (`:65-76`) are left out, only log lines
//! use them.

pub mod remotebwe;

// bwe.go:27-30
/// Seconds.
pub const DEFAULT_RTT: f64 = 0.070;
pub const RTT_SMOOTHING_FACTOR: f64 = 0.5;

// bwe.go:34-40
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BweType {
    #[default]
    None,
    Remote,
    SendSide,
}

// bwe.go:57-63
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CongestionState {
    #[default]
    None,
    /// The estimator from REMB never gives this one.
    EarlyWarning,
    Congested,
}

// bwe.go:119-121
/// The call Go makes to `BWEListener.OnCongestionStateChange`, as a value.
///
/// `from` and `to` can both be `Congested`: the capacity changed again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CongestionStateChange {
    pub from: CongestionState,
    pub to: CongestionState,
    /// Bits per second.
    pub estimated_available_channel_capacity: i64,
}
