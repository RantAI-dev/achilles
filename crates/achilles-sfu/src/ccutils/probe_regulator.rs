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
// Rust port of pkg/sfu/ccutils/probe_regulator.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and the time is an argument.

//! When the next probe is allowed, and how long it lasts.
//!
//! Left out: the `Logger` of `ProbeRegulatorParams` (`:50-53`), which nothing in the file uses. The
//! config is what remains of the params, so it is passed as it is.

use super::go_convert::go_int64;
use super::probe_signal::ProbeSignal;
use crate::packet::MonoNanos;

const SECOND: i64 = 1_000_000_000;

// probe_regulator.go:26-34
/// Durations are nanoseconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProbeRegulatorConfig {
    pub base_interval: i64,
    pub backoff_factor: f64,
    pub max_interval: i64,

    pub min_duration: i64,
    pub max_duration: i64,
    pub duration_increase_factor: f64,
}

// probe_regulator.go:36-46
pub const DEFAULT_PROBE_REGULATOR_CONFIG: ProbeRegulatorConfig = ProbeRegulatorConfig {
    base_interval: 3 * SECOND,
    backoff_factor: 1.5,
    max_interval: 120 * SECOND,

    min_duration: SECOND / 5,
    max_duration: 20 * SECOND,
    duration_increase_factor: 1.5,
};

impl Default for ProbeRegulatorConfig {
    fn default() -> Self {
        DEFAULT_PROBE_REGULATOR_CONFIG
    }
}

// probe_regulator.go:55-61
#[derive(Debug, Clone)]
pub struct ProbeRegulator {
    config: ProbeRegulatorConfig,

    probe_interval: i64,
    probe_duration: i64,
    next_probe_earliest_at: MonoNanos,
}

/// Every field of the Go struct, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProbeRegulatorState {
    pub config: ProbeRegulatorConfig,
    pub probe_interval: i64,
    pub probe_duration: i64,
    pub next_probe_earliest_at: MonoNanos,
}

impl ProbeRegulator {
    // probe_regulator.go:63-70
    #[must_use]
    pub fn new(config: ProbeRegulatorConfig, now: MonoNanos) -> Self {
        Self {
            config,
            probe_interval: config.base_interval,
            probe_duration: config.min_duration,
            next_probe_earliest_at: now,
        }
    }

    // probe_regulator.go:72-74
    /// Not yet at the earliest time itself, only after it.
    #[must_use]
    pub fn can_probe(&self, now: MonoNanos) -> bool {
        now > self.next_probe_earliest_at
    }

    // probe_regulator.go:76-78
    #[must_use]
    pub fn probe_duration(&self) -> i64 {
        self.probe_duration
    }

    // probe_regulator.go:80-106
    /// Takes what the last probe said. The wait for the next one counts from `base_time`, or from
    /// `now` without one.
    pub fn probe_signal(
        &mut self,
        probe_signal: ProbeSignal,
        base_time: Option<MonoNanos>,
        now: MonoNanos,
    ) {
        if probe_signal == ProbeSignal::Congesting {
            // wait longer till next probe
            self.probe_interval =
                scaled_milliseconds(self.probe_interval, self.config.backoff_factor);
            if self.probe_interval > self.config.max_interval {
                self.probe_interval = self.config.max_interval;
            }

            // revert back to starting with shortest probe
            self.probe_duration = self.config.min_duration;
        } else {
            // probe can be started again after minimal interval as previous congestion signal indicated congestion clearing
            self.probe_interval = self.config.base_interval;

            // can do longer probe after a good probe
            self.probe_duration =
                scaled_milliseconds(self.probe_duration, self.config.duration_increase_factor);
            if self.probe_duration > self.config.max_duration {
                self.probe_duration = self.config.max_duration;
            }
        }

        // Go's time.Time has room for every sum of the two, here a sum out of range is the limit
        self.next_probe_earliest_at = base_time.unwrap_or(now).saturating_add(self.probe_interval);
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ProbeRegulatorState {
        ProbeRegulatorState {
            config: self.config,
            probe_interval: self.probe_interval,
            probe_duration: self.probe_duration,
            next_probe_earliest_at: self.next_probe_earliest_at,
        }
    }
}

/// `time.Duration(float64(duration.Milliseconds())*factor) * time.Millisecond` of `:83` and `:95`:
/// cut to whole milliseconds before the product and again after it.
fn scaled_milliseconds(duration: i64, factor: f64) -> i64 {
    let milliseconds = duration / 1_000_000;
    go_int64(milliseconds as f64 * factor).wrapping_mul(1_000_000)
}

#[cfg(test)]
#[path = "probe_regulator_tests.rs"]
mod tests;
