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
// Rust port of pkg/sfu/bwe/remotebwe/nack_tracker.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and the time is an argument.

//! The share of repeated resend requests (NACKs) in the packets sent, over a window that starts with
//! the first repeated one.
//!
//! Left out because only log lines use them: `MarshalLogObject` (`:112-128`) and the `Name` and
//! `Logger` of `nackTrackerParams` (`:49-53`).

use crate::packet::MonoNanos;

// nack_tracker.go:27-31
/// Durations are nanoseconds, 0 switches a limit off.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NackTrackerConfig {
    pub window_min_duration: i64,
    pub window_max_duration: i64,
    pub ratio_threshold: f64,
}

// nack_tracker.go:34-38
pub const DEFAULT_NACK_TRACKER_CONFIG_PROBE: NackTrackerConfig = NackTrackerConfig {
    window_min_duration: 500_000_000,
    window_max_duration: 1_000_000_000,
    ratio_threshold: 0.04,
};

// nack_tracker.go:40-44
pub const DEFAULT_NACK_TRACKER_CONFIG_NON_PROBE: NackTrackerConfig = NackTrackerConfig {
    window_min_duration: 2_000_000_000,
    window_max_duration: 3_000_000_000,
    ratio_threshold: 0.08,
};

// nack_tracker.go:55-61
#[derive(Debug, Clone)]
pub struct NackTracker {
    config: NackTrackerConfig,

    /// `None` is Go's zero time: no window is open.
    window_start_time: Option<MonoNanos>,
    packets: u32,
    repeated_nacks: u32,
}

/// Every field of the Go struct, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq)]
pub struct NackTrackerState {
    pub config: NackTrackerConfig,
    pub window_start_time: Option<MonoNanos>,
    pub packets: u32,
    pub repeated_nacks: u32,
}

impl NackTracker {
    // nack_tracker.go:63-67
    #[must_use]
    pub fn new(config: NackTrackerConfig) -> Self {
        Self {
            config,
            window_start_time: None,
            packets: 0,
            repeated_nacks: 0,
        }
    }

    // nack_tracker.go:69-90
    pub fn add(&mut self, packets: u32, repeated_nacks: u32, now: MonoNanos) {
        if self.config.window_max_duration != 0
            && let Some(start) = self.window_start_time
            && now.saturating_sub(start) > self.config.window_max_duration
        {
            self.window_start_time = None;
            self.packets = 0;
            self.repeated_nacks = 0;
        }

        //
        // Start NACK monitoring window only when a repeated NACK happens.
        // This allows locking tightly to when NACKs start happening and
        // check if the NACKs keep adding up (potentially a sign of congestion)
        // or isolated losses
        //
        if self.repeated_nacks == 0 && repeated_nacks != 0 {
            self.window_start_time = Some(now);
        }

        if self.window_start_time.is_some() {
            self.packets = self.packets.wrapping_add(packets);
            self.repeated_nacks = self.repeated_nacks.wrapping_add(repeated_nacks);
        }
    }

    // nack_tracker.go:92-102
    #[must_use]
    pub fn get_ratio(&self) -> f64 {
        let mut ratio = 0.0;
        if self.packets != 0 {
            ratio = f64::from(self.repeated_nacks) / f64::from(self.packets);
            if ratio > 1.0 {
                ratio = 1.0;
            }
        }

        ratio
    }

    // nack_tracker.go:104-110
    #[must_use]
    pub fn is_triggered(&self, now: MonoNanos) -> bool {
        if self.config.window_min_duration != 0
            && let Some(start) = self.window_start_time
            && now.saturating_sub(start) > self.config.window_min_duration
        {
            return self.get_ratio() > self.config.ratio_threshold;
        }

        false
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> NackTrackerState {
        NackTrackerState {
            config: self.config,
            window_start_time: self.window_start_time,
            packets: self.packets,
            repeated_nacks: self.repeated_nacks,
        }
    }
}

#[cfg(test)]
#[path = "nack_tracker_tests.rs"]
mod tests;
