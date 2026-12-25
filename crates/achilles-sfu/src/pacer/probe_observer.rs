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
// Rust port of pkg/sfu/pacer/probe_observer.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, the time is an argument, the listener's call is a return value, no lock.

//! Counts what was really sent while a probe cluster runs, and says when it is complete.
//!
//! Left out: the lock, `SetPacerProbeObserverListener` (`:45-47`), because
//! [`ProbeObserver::record_packet`] returns the call, and the debug log line in `EndProbeCluster`
//! (`:72-77`).

use crate::ccutils::prober::{
    PROBE_CLUSTER_INFO_INVALID, ProbeClusterId, ProbeClusterInfo, ProbeClusterResult,
};
use crate::packet::MonoNanos;

/// One field per warning Go logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counters {
    /// `probe_observer.go:51-54`
    pub start_when_already_active: u64,
    /// `probe_observer.go:86-90`
    pub end_of_non_active_cluster: u64,
}

// probe_observer.go:28-37
#[derive(Debug, Clone, Default)]
pub struct ProbeObserver {
    is_in_probe: bool,
    pci: ProbeClusterInfo,
    counters: Counters,
}

/// Every field of the Go struct but the lock and the listener, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeObserverState {
    pub is_in_probe: bool,
    pub pci: ProbeClusterInfo,
    pub counters: Counters,
}

impl ProbeObserver {
    // probe_observer.go:39-43
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    // probe_observer.go:49-67
    /// Changes nothing while another cluster is active, also when that one is complete and nobody
    /// ended it yet.
    pub fn start_probe_cluster(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        if self.is_in_probe {
            self.counters.start_when_already_active =
                self.counters.start_when_already_active.wrapping_add(1);
            return;
        }

        self.pci = pci;
        self.pci.result = ProbeClusterResult {
            start_time: Some(now),
            ..ProbeClusterResult::default()
        };

        self.is_in_probe = true;
    }

    // probe_observer.go:69-101
    /// Gives [`PROBE_CLUSTER_INFO_INVALID`] when this cluster is not the active one.
    pub fn end_probe_cluster(
        &mut self,
        probe_cluster_id: ProbeClusterId,
        now: MonoNanos,
    ) -> ProbeClusterInfo {
        if !self.is_in_probe {
            // probe not active
            return PROBE_CLUSTER_INFO_INVALID;
        }

        if self.pci.id != probe_cluster_id {
            // probe cluster id not active
            self.counters.end_of_non_active_cluster =
                self.counters.end_of_non_active_cluster.wrapping_add(1);
            return PROBE_CLUSTER_INFO_INVALID;
        }

        if self.pci.result.end_time.is_none() {
            self.pci.result.end_time = Some(now);
        }

        self.is_in_probe = false;

        self.pci
    }

    // probe_observer.go:103-141
    /// Counts one packet of `size` bytes. Returns the cluster Go passes to
    /// `OnPacerProbeObserverClusterComplete`, when this packet completes it.
    #[must_use = "Go tells its listener that the cluster is complete"]
    pub fn record_packet(
        &mut self,
        size: i64,
        is_rtx: bool,
        probe_cluster_id: ProbeClusterId,
        is_probe: bool,
        now: MonoNanos,
    ) -> Option<ProbeClusterId> {
        if !self.is_in_probe {
            return None;
        }

        let result = &mut self.pci.result;
        if probe_cluster_id != self.pci.id || result.end_time.is_some() {
            return None;
        }

        if is_probe {
            result.packets_probe = result.packets_probe.wrapping_add(1);
            result.bytes_probe = result.bytes_probe.wrapping_add(size);
        } else if is_rtx {
            result.packets_non_probe_rtx = result.packets_non_probe_rtx.wrapping_add(1);
            result.bytes_non_probe_rtx = result.bytes_non_probe_rtx.wrapping_add(size);
        } else {
            result.packets_non_probe_primary = result.packets_non_probe_primary.wrapping_add(1);
            result.bytes_non_probe_primary = result.bytes_non_probe_primary.wrapping_add(size);
        }

        // `start_probe_cluster` always sets the start time. The end time is not set, checked above
        let elapsed = now.wrapping_sub(result.start_time.unwrap_or(0));
        if result.bytes() >= self.pci.goal.desired_bytes && elapsed >= self.pci.goal.duration {
            result.end_time = Some(now);
            result.is_completed = true;
            return Some(self.pci.id);
        }

        None
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ProbeObserverState {
        ProbeObserverState {
            is_in_probe: self.is_in_probe,
            pci: self.pci,
            counters: self.counters,
        }
    }
}

#[cfg(test)]
#[path = "probe_observer_tests.rs"]
mod tests;
