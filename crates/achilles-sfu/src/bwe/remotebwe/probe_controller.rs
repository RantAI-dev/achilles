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
// Rust port of pkg/sfu/bwe/remotebwe/probe_controller.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and the time is an argument.

//! Which part of a probe the estimator is in: none, probing, or the time after the last probe packet
//! in which its effect on the estimates still arrives.
//!
//! Left out because only log lines use it: `probeControllerState.String` (`:37-48`). The `Logger` of
//! `probeControllerParams` (`:72-75`) goes with it, so the config is passed as it is.
//!
//! Go embeds the `ProbeRegulator`, so its `ProbeDuration` and `ProbeSignal` are methods of the
//! controller too. Here they are written out.

use crate::bwe::{DEFAULT_RTT, RTT_SMOOTHING_FACTOR};
use crate::ccutils::go_convert::go_int64;
use crate::ccutils::probe_regulator::{
    DEFAULT_PROBE_REGULATOR_CONFIG, ProbeRegulator, ProbeRegulatorConfig, ProbeRegulatorState,
};
use crate::ccutils::probe_signal::ProbeSignal;
use crate::ccutils::prober::{
    PROBE_CLUSTER_ID_INVALID, PROBE_CLUSTER_INFO_INVALID, ProbeClusterInfo,
};
use crate::packet::MonoNanos;

/// `float64(time.Second)`.
const SECOND: f64 = 1e9;

// probe_controller.go:29-35
/// Go's `probeControllerState`. [`ProbeControllerState`] is the dump of the whole controller.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProbeControllerPhase {
    #[default]
    None,
    Probing,
    Hangover,
}

// probe_controller.go:52-58
/// Durations are nanoseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProbeControllerConfig {
    pub probe_regulator: ProbeRegulatorConfig,

    pub settle_wait_num_rtt: u32,
    pub settle_wait_min: i64,
    pub settle_wait_max: i64,
}

// probe_controller.go:60-68
pub const DEFAULT_PROBE_CONTROLLER_CONFIG: ProbeControllerConfig = ProbeControllerConfig {
    probe_regulator: DEFAULT_PROBE_REGULATOR_CONFIG,

    settle_wait_num_rtt: 5,
    settle_wait_min: 250_000_000,
    settle_wait_max: 5_000_000_000,
};

impl Default for ProbeControllerConfig {
    fn default() -> Self {
        DEFAULT_PROBE_CONTROLLER_CONFIG
    }
}

/// One field per warning Go logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counters {
    /// `probe_controller.go:130-132`
    pub start_in_unexpected_state: u64,
}

// probe_controller.go:77-87
#[derive(Debug, Clone)]
pub struct ProbeController {
    config: ProbeControllerConfig,

    state: ProbeControllerPhase,
    state_switched_at: MonoNanos,

    pci: ProbeClusterInfo,
    /// Seconds.
    rtt: f64,

    probe_regulator: ProbeRegulator,

    counters: Counters,
}

/// Every field of the Go struct, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProbeControllerState {
    pub config: ProbeControllerConfig,
    pub state: ProbeControllerPhase,
    pub state_switched_at: MonoNanos,
    pub pci: ProbeClusterInfo,
    pub rtt: f64,
    pub probe_regulator: ProbeRegulatorState,
    pub counters: Counters,
}

impl ProbeController {
    // probe_controller.go:89-103
    #[must_use]
    pub fn new(config: ProbeControllerConfig, now: MonoNanos) -> Self {
        Self {
            config,
            state: ProbeControllerPhase::None,
            state_switched_at: now,
            pci: PROBE_CLUSTER_INFO_INVALID,
            rtt: DEFAULT_RTT,
            probe_regulator: ProbeRegulator::new(config.probe_regulator, now),
            counters: Counters::default(),
        }
    }

    // probe_controller.go:105-115
    /// `rtt` is in seconds.
    pub fn update_rtt(&mut self, rtt: f64) {
        if rtt == 0.0 {
            self.rtt = DEFAULT_RTT;
        } else if self.rtt == 0.0 {
            self.rtt = rtt;
        } else {
            self.rtt = RTT_SMOOTHING_FACTOR * rtt + (1.0 - RTT_SMOOTHING_FACTOR) * self.rtt;
        }
    }

    // probe_controller.go:117-119
    /// Seconds.
    #[must_use]
    pub fn get_rtt(&self) -> f64 {
        self.rtt
    }

    // probe_controller.go:121-123
    #[must_use]
    pub fn can_probe(&self, now: MonoNanos) -> bool {
        self.state == ProbeControllerPhase::None && self.probe_regulator.can_probe(now)
    }

    // probe_controller.go:125-127
    #[must_use]
    pub fn is_in_probe(&self) -> bool {
        self.state != ProbeControllerPhase::None
    }

    // probe_controller.go:129-136
    /// As in Go, a start during another probe replaces the cluster. While that one is still probing
    /// the time of the switch stays the old one.
    pub fn probe_cluster_starting(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        if self.state != ProbeControllerPhase::None {
            self.counters.start_in_unexpected_state =
                self.counters.start_in_unexpected_state.wrapping_add(1);
        }

        self.set_state(ProbeControllerPhase::Probing, now);
        self.pci = pci;
    }

    // probe_controller.go:138-145
    /// As in Go, only the number of the cluster is compared, not the state. So a second call for the
    /// same cluster after its end starts the hangover again.
    pub fn probe_cluster_done(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        if self.pci.id != pci.id {
            return;
        }

        self.pci.result = pci.result;
        self.set_state(ProbeControllerPhase::Hangover, now);
    }

    // probe_controller.go:147-153
    /// Only an estimate above the goal reaches it. As in Go, the last cluster still counts after its
    /// end.
    #[must_use]
    pub fn probe_cluster_is_goal_reached(&self, estimate: i64) -> bool {
        if self.pci.id == PROBE_CLUSTER_ID_INVALID {
            return false;
        }

        estimate > self.pci.goal.desired_bps
    }

    // probe_controller.go:155-173
    /// The cluster, once its hangover is over. `None` is Go's `ProbeClusterInfoInvalid, false`.
    pub fn maybe_finalize_probe(&mut self, now: MonoNanos) -> Option<ProbeClusterInfo> {
        if self.state != ProbeControllerPhase::Hangover {
            return None;
        }

        let mut settle_wait =
            go_int64(f64::from(self.config.settle_wait_num_rtt) * self.rtt * SECOND);
        if settle_wait < self.config.settle_wait_min {
            settle_wait = self.config.settle_wait_min;
        }
        if settle_wait > self.config.settle_wait_max {
            settle_wait = self.config.settle_wait_max;
        }
        // As Go's Time.Sub, which stops at the limits
        if now.saturating_sub(self.state_switched_at) < settle_wait {
            return None;
        }

        self.set_state(ProbeControllerPhase::None, now);
        Some(self.pci)
    }

    // probe_controller.go:175-182
    fn set_state(&mut self, state: ProbeControllerPhase, now: MonoNanos) {
        if state == self.state {
            return;
        }

        self.state = state;
        self.state_switched_at = now;
    }

    /// `ProbeRegulator.ProbeDuration`, nanoseconds.
    #[must_use]
    pub fn probe_duration(&self) -> i64 {
        self.probe_regulator.probe_duration()
    }

    /// `ProbeRegulator.ProbeSignal`.
    pub fn probe_signal(
        &mut self,
        probe_signal: ProbeSignal,
        base_time: Option<MonoNanos>,
        now: MonoNanos,
    ) {
        self.probe_regulator
            .probe_signal(probe_signal, base_time, now);
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ProbeControllerState {
        ProbeControllerState {
            config: self.config,
            state: self.state,
            state_switched_at: self.state_switched_at,
            pci: self.pci,
            rtt: self.rtt,
            probe_regulator: self.probe_regulator.debug_state(),
            counters: self.counters,
        }
    }
}

#[cfg(test)]
#[path = "probe_controller_tests.rs"]
mod tests;
