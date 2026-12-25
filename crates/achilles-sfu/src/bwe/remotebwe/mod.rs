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
// Rust port of pkg/sfu/bwe/remotebwe/remote_bwe.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, the time is an argument, the listener's call is a return value, no lock.

//! How much a subscriber's link can carry, from the estimate its browser reports (REMB) and the
//! share of repeated NACKs.
//!
//! Left out: the lock, `SetBWEListener` and `getBWEListener` (`:90-102`), because
//! [`RemoteBwe::handle_remb`] returns the call; the debug log lines; and `bwe.NullBWE`, which Go
//! embeds only for the calls of the other estimator.
//!
//! Go logs no warning or error in this file. The one of the probe controller is counted there, see
//! [`RemoteBwe::probe_counters`].

pub mod channel_observer;
pub mod nack_tracker;
pub mod probe_controller;

use self::channel_observer::{
    ChannelCongestionReason, ChannelObserver, ChannelObserverConfig, ChannelObserverState,
    ChannelTrend, DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE, DEFAULT_CHANNEL_OBSERVER_CONFIG_PROBE,
};
use self::probe_controller::{
    Counters, DEFAULT_PROBE_CONTROLLER_CONFIG, ProbeController, ProbeControllerConfig,
    ProbeControllerState,
};
use super::{BweType, CongestionState, CongestionStateChange};
use crate::ccutils::go_convert::go_int64;
use crate::ccutils::probe_signal::ProbeSignal;
use crate::ccutils::prober::ProbeClusterInfo;
use crate::packet::MonoNanos;

// remote_bwe.go:31-37
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RemoteBweConfig {
    pub nack_ratio_attenuator: f64,
    pub expected_usage_threshold: f64,
    pub channel_observer_probe: ChannelObserverConfig,
    pub channel_observer_non_probe: ChannelObserverConfig,
    pub probe_controller: ProbeControllerConfig,
}

// remote_bwe.go:39-47
impl Default for RemoteBweConfig {
    fn default() -> Self {
        Self {
            nack_ratio_attenuator: 0.4,
            expected_usage_threshold: 0.95,
            channel_observer_probe: DEFAULT_CHANNEL_OBSERVER_CONFIG_PROBE,
            channel_observer_non_probe: DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE,
            probe_controller: DEFAULT_PROBE_CONTROLLER_CONFIG,
        }
    }
}

// remote_bwe.go:56-75
#[derive(Debug, Clone)]
pub struct RemoteBwe {
    config: RemoteBweConfig,

    last_received_estimate: i64,
    last_expected_bandwidth_usage: i64,
    committed_channel_capacity: i64,

    probe_controller: ProbeController,

    channel_observer: ChannelObserver,

    congestion_state: CongestionState,
    congestion_state_switched_at: MonoNanos,
}

/// Every field of the Go struct but the lock and the listener, for the tests. `rtt` is the one of
/// `probe_controller` once more, because the recorded dumps without a probe have only that.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteBweState {
    pub config: RemoteBweConfig,
    pub last_received_estimate: i64,
    pub last_expected_bandwidth_usage: i64,
    pub committed_channel_capacity: i64,
    pub congestion_state: CongestionState,
    pub congestion_state_switched_at: MonoNanos,
    pub rtt: f64,
    pub channel_observer: ChannelObserverState,
    pub probe_controller: ProbeControllerState,
}

impl RemoteBwe {
    // remote_bwe.go:77-84
    #[must_use]
    pub fn new(config: RemoteBweConfig, now: MonoNanos) -> Self {
        let mut r = Self {
            config,
            last_received_estimate: 0,
            last_expected_bandwidth_usage: 0,
            committed_channel_capacity: 0,
            probe_controller: ProbeController::new(config.probe_controller, now),
            channel_observer: ChannelObserver::new(config.channel_observer_non_probe, now),
            congestion_state: CongestionState::None,
            congestion_state_switched_at: now,
        };

        r.reset(now);
        r
    }

    // remote_bwe.go:86-88
    #[must_use]
    pub fn bwe_type(&self) -> BweType {
        BweType::Remote
    }

    // remote_bwe.go:104-121
    /// As in Go, nothing tells the caller that the state was `Congested` before.
    pub fn reset(&mut self, now: MonoNanos) {
        self.last_received_estimate = 0;
        self.last_expected_bandwidth_usage = 0;
        self.committed_channel_capacity = 100_000_000;

        self.congestion_state = CongestionState::None;
        self.congestion_state_switched_at = now;

        self.probe_controller = ProbeController::new(self.config.probe_controller, now);

        self.new_channel_observer(now);
    }

    // remote_bwe.go:123-152
    /// Takes one estimate of the browser, in bits per second, with what was sent since the last one.
    /// Returns the call Go makes to its listener, if it makes one.
    #[must_use = "Go tells its listener about this change"]
    pub fn handle_remb(
        &mut self,
        received_estimate: i64,
        expected_bandwidth_usage: i64,
        sent_packets: u32,
        repeated_nacks: u32,
        now: MonoNanos,
    ) -> Option<CongestionStateChange> {
        self.last_received_estimate = received_estimate;
        self.last_expected_bandwidth_usage = expected_bandwidth_usage;

        // in probe, freeze channel observer state if probe causes congestion till the probe is done,
        // this is to ensure that probe result is not marked a success,
        // an unsuccessful probe will not up allocate any tracks
        if self.congestion_state != CongestionState::None && self.probe_controller.is_in_probe() {
            return None;
        }

        self.channel_observer
            .add_estimate(self.last_received_estimate, now);
        self.channel_observer
            .add_nack(sent_packets, repeated_nacks, now);

        self.congestion_detection_state_machine(now)
    }

    // remote_bwe.go:154-159
    /// `rtt` is in seconds.
    pub fn update_rtt(&mut self, rtt: f64) {
        self.probe_controller.update_rtt(rtt);
    }

    // remote_bwe.go:161-195
    fn congestion_detection_state_machine(
        &mut self,
        now: MonoNanos,
    ) -> Option<CongestionStateChange> {
        let from_state = self.congestion_state;
        let mut to_state = self.congestion_state;
        let mut update = false;
        let (trend, reason) = self.channel_observer.get_trend(now);

        match from_state {
            CongestionState::None => {
                if trend == ChannelTrend::Congesting
                    && (self.probe_controller.is_in_probe()
                        || self.estimate_available_channel_capacity(reason))
                {
                    // when in probe, if congested, stays there till probe is done,
                    // the estimate stays at pre-probe level
                    to_state = CongestionState::Congested;
                }
            }

            CongestionState::Congested => {
                if trend == ChannelTrend::Congesting {
                    if self.estimate_available_channel_capacity(reason) {
                        // update state as this needs to reset switch time to wait for congestion min duration again
                        update = true;
                    }
                } else {
                    to_state = CongestionState::None;
                }
            }

            // Go's switch has no case for it, and nothing sets it
            CongestionState::EarlyWarning => {}
        }

        if to_state != from_state || update {
            let (from, to) = self.update_congestion_state(to_state, now);
            return Some(CongestionStateChange {
                from,
                to,
                estimated_available_channel_capacity: self.committed_channel_capacity,
            });
        }

        None
    }

    // remote_bwe.go:197-226
    fn estimate_available_channel_capacity(&mut self, reason: ChannelCongestionReason) -> bool {
        let mut estimate_to_commit = match reason {
            ChannelCongestionReason::Loss => go_int64(
                self.last_expected_bandwidth_usage as f64
                    * (1.0
                        - self.config.nack_ratio_attenuator
                            * self.channel_observer.get_nack_ratio()),
            ),
            ChannelCongestionReason::None | ChannelCongestionReason::Estimate => {
                self.last_received_estimate
            }
        };
        if estimate_to_commit > self.last_received_estimate {
            estimate_to_commit = self.last_received_estimate;
        }

        let commit_threshold = go_int64(
            self.config.expected_usage_threshold * self.last_expected_bandwidth_usage as f64,
        );
        if estimate_to_commit > commit_threshold
            || self.committed_channel_capacity == estimate_to_commit
        {
            return false;
        }

        self.committed_channel_capacity = estimate_to_commit;
        true
    }

    // remote_bwe.go:228-241
    fn update_congestion_state(
        &mut self,
        state: CongestionState,
        now: MonoNanos,
    ) -> (CongestionState, CongestionState) {
        let from_state = self.congestion_state;
        self.congestion_state = state;
        self.congestion_state_switched_at = now;
        (from_state, self.congestion_state)
    }

    // remote_bwe.go:243-248
    #[must_use]
    pub fn congestion_state(&self) -> CongestionState {
        self.congestion_state
    }

    /// Bits per second. Go has no such function, its listener keeps the value of the last call.
    #[must_use]
    pub fn committed_channel_capacity(&self) -> i64 {
        self.committed_channel_capacity
    }

    // remote_bwe.go:250-255
    #[must_use]
    pub fn can_probe(&self, now: MonoNanos) -> bool {
        self.congestion_state == CongestionState::None && self.probe_controller.can_probe(now)
    }

    // remote_bwe.go:257-262
    /// How long the next probe should last, in nanoseconds.
    #[must_use]
    pub fn probe_duration(&self) -> i64 {
        self.probe_controller.probe_duration()
    }

    // remote_bwe.go:264-279
    pub fn probe_cluster_starting(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        self.last_expected_bandwidth_usage = pci.goal.expected_usage_bps;

        self.probe_controller.probe_cluster_starting(pci, now);
        self.new_channel_observer(now);
    }

    // remote_bwe.go:281-286
    pub fn probe_cluster_done(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        self.probe_controller.probe_cluster_done(pci, now);
    }

    // remote_bwe.go:288-299
    #[must_use]
    pub fn probe_cluster_is_goal_reached(&self) -> bool {
        if !self.probe_controller.is_in_probe()
            || self.congestion_state != CongestionState::None
            || !self.channel_observer.has_enough_estimate_samples()
        {
            return false;
        }

        self.probe_controller
            .probe_cluster_is_goal_reached(self.channel_observer.get_highest_estimate())
    }

    // remote_bwe.go:301-342
    /// Ends the probe once the time after its last packet is over: what it said, and the committed
    /// capacity in bits per second. `None` is Go's `ProbeSignalInconclusive, 0, false`: no probe, or
    /// not over yet.
    ///
    /// As in Go, the congestion of a probe goes back to `CongestionState::None` here without a
    /// [`CongestionStateChange`], and the time of the switch stays the old one.
    pub fn probe_cluster_finalize(&mut self, now: MonoNanos) -> Option<(ProbeSignal, i64)> {
        let pci = self.probe_controller.maybe_finalize_probe(now)?;

        // switch to a non-probe channel observer on probe end,
        // reset congestion state to get a fresh trend
        let has_enough_estimate_samples = self.channel_observer.has_enough_estimate_samples();
        let highest_estimate = self.channel_observer.get_highest_estimate();
        let probe_congestion_state = self.congestion_state;

        self.congestion_state = CongestionState::None;
        self.new_channel_observer(now);

        let mut probe_signal = ProbeSignal::NotCongesting;
        if probe_congestion_state != CongestionState::None {
            probe_signal = ProbeSignal::Congesting;
        } else if !has_enough_estimate_samples {
            probe_signal = ProbeSignal::Inconclusive;
        } else if highest_estimate > self.committed_channel_capacity {
            self.committed_channel_capacity = highest_estimate;
        }

        self.probe_controller
            .probe_signal(probe_signal, pci.created_at, now);
        Some((probe_signal, self.committed_channel_capacity))
    }

    // remote_bwe.go:344-359
    fn new_channel_observer(&mut self, now: MonoNanos) {
        let config = if self.probe_controller.is_in_probe() {
            self.config.channel_observer_probe
        } else {
            self.config.channel_observer_non_probe
        };

        self.channel_observer = ChannelObserver::new(config, now);
    }

    /// What the probe controller counted since the last [`RemoteBwe::reset`], which makes a new one.
    #[must_use]
    pub fn probe_counters(&self) -> Counters {
        self.probe_controller.counters()
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> RemoteBweState {
        RemoteBweState {
            config: self.config,
            last_received_estimate: self.last_received_estimate,
            last_expected_bandwidth_usage: self.last_expected_bandwidth_usage,
            committed_channel_capacity: self.committed_channel_capacity,
            congestion_state: self.congestion_state,
            congestion_state_switched_at: self.congestion_state_switched_at,
            rtt: self.probe_controller.get_rtt(),
            channel_observer: self.channel_observer.debug_state(),
            probe_controller: self.probe_controller.debug_state(),
        }
    }
}

#[cfg(test)]
#[path = "remote_bwe_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "remote_bwe_probe_tests.rs"]
mod probe_tests;
