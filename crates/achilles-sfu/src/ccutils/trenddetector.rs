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
// Rust port of pkg/sfu/ccutils/trenddetector.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and the time is an argument.

//! Tells whether a series of values rises or falls, from the order of its last samples.
//!
//! Left out because only log lines use them: `TrendDirection.String` (`:35-46`),
//! `trendDetectorSampleElapsed` (`:61-70`), `MarshalLogObject` (`:169-192`) and the `Name` and
//! `Logger` of `TrendDetectorParams` (`:85-89`).

use std::fmt;

use crate::packet::MonoNanos;

// trenddetector.go:27-33
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TrendDirection {
    #[default]
    Inconclusive,
    Upward,
    Downward,
}

mod sealed {
    pub trait Sealed {}
    impl Sealed for i64 {}
    impl Sealed for f64 {}
}

// trenddetector.go:50-52
/// The types a value can be. The default of both is the 0 Go starts from.
pub trait TrendDetectorNumber: sealed::Sealed + Copy + Default + PartialOrd + fmt::Debug {}
impl TrendDetectorNumber for i64 {}
impl TrendDetectorNumber for f64 {}

// trenddetector.go:56-59
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrendDetectorSample<T> {
    pub value: T,
    pub at: MonoNanos,
}

// trenddetector.go:74-81
/// Durations are nanoseconds. The defaults of LiveKit are in `bwe::remotebwe::channel_observer`.
///
/// The two counts are unsigned: Go takes a negative `RequiredSamples` and panics on the first value.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TrendDetectorConfig {
    pub required_samples: usize,
    pub required_samples_min: usize,
    pub downward_trend_threshold: f64,
    pub downward_trend_max_wait: i64,
    pub collapse_threshold: i64,
    pub validity_window: i64,
}

// trenddetector.go:91-101
#[derive(Debug, Clone)]
pub struct TrendDetector<T> {
    config: TrendDetectorConfig,

    start_time: MonoNanos,
    num_samples: usize,
    samples: Vec<TrendDetectorSample<T>>,
    lowest_value: T,
    highest_value: T,

    direction: TrendDirection,
}

/// Every field of the Go struct, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq)]
pub struct TrendDetectorState<T> {
    pub config: TrendDetectorConfig,
    pub start_time: MonoNanos,
    pub num_samples: usize,
    pub samples: Vec<TrendDetectorSample<T>>,
    pub lowest_value: T,
    pub highest_value: T,
    pub direction: TrendDirection,
}

impl<T: TrendDetectorNumber> TrendDetector<T> {
    // trenddetector.go:103-109
    #[must_use]
    pub fn new(config: TrendDetectorConfig, now: MonoNanos) -> Self {
        Self {
            config,
            start_time: now,
            num_samples: 0,
            samples: Vec::new(),
            lowest_value: T::default(),
            highest_value: T::default(),
            direction: TrendDirection::Inconclusive,
        }
    }

    // trenddetector.go:111-117
    pub fn seed(&mut self, value: T, now: MonoNanos) {
        if !self.samples.is_empty() {
            return;
        }

        self.samples.push(TrendDetectorSample { value, at: now });
    }

    // trenddetector.go:119-151
    pub fn add_value(&mut self, value: T, now: MonoNanos) {
        self.num_samples = self.num_samples.wrapping_add(1);
        // As in Go, a lowest value of 0 counts as "none yet", so the next value replaces it
        if self.lowest_value == T::default() || value < self.lowest_value {
            self.lowest_value = value;
        }
        if value > self.highest_value {
            self.highest_value = value;
        }

        // Ignore duplicate values in collapse window.
        //
        // Bandwidth estimate is received periodically. If the estimate does not change, it will be repeated.
        // When there is congestion, there are several estimates received with decreasing values.
        //
        // Using a sliding window, collapsing repeated values and waiting for falling trend to ensure that
        // the reaction is not too fast, i. e. reacting to falling values too quick could mean a lot of re-allocation
        // resulting in layer switches, key frames and more congestion.
        //
        // But, on the flip side, estimate could fall once or twice within a sliding window and stay there.
        // In those cases, using a collapse window to record a value even if it is duplicate. By doing that,
        // a trend could be detected eventually. It will be delayed, but that is fine with slow changing estimates.
        if let Some(last_sample) = self.samples.last()
            && last_sample.value == value
            && self.config.collapse_threshold > 0
            && now.saturating_sub(last_sample.at) < self.config.collapse_threshold
        {
            return;
        }

        self.samples.push(TrendDetectorSample { value, at: now });
        self.prune(now);
        self.update_direction();
    }

    // trenddetector.go:153-155
    #[must_use]
    pub fn get_lowest(&self) -> T {
        self.lowest_value
    }

    // trenddetector.go:157-159
    #[must_use]
    pub fn get_highest(&self) -> T {
        self.highest_value
    }

    // trenddetector.go:161-163
    #[must_use]
    pub fn get_direction(&self) -> TrendDirection {
        self.direction
    }

    // trenddetector.go:165-167
    #[must_use]
    pub fn has_enough_samples(&self) -> bool {
        self.num_samples >= self.config.required_samples
    }

    // trenddetector.go:194-235
    fn prune(&mut self, now: MonoNanos) {
        // prune based on a few rules

        //  1. If there are more than required samples
        if let Some(excess) = self.samples.len().checked_sub(self.config.required_samples) {
            self.samples.drain(..excess);
        }

        // 2. drop samples that are too old
        if !self.samples.is_empty() && self.config.validity_window > 0 {
            let cutoff_time = now.saturating_sub(self.config.validity_window);
            if let Some(cutoff_index) = self.samples.iter().position(|s| s.at > cutoff_time) {
                self.samples.drain(..cutoff_index);
            }
        }

        //  3. collapse same values at the front to just the last of those samples
        if let Some(first_value) = self.samples.first().map(|s| s.value) {
            let same = self
                .samples
                .iter()
                .skip(1)
                .position(|s| s.value != first_value)
                // all values are the same, just keep the last one
                .unwrap_or_else(|| self.samples.len().saturating_sub(1));
            self.samples.drain(..same);
        }
    }

    // trenddetector.go:237-253
    fn update_direction(&mut self) {
        if self.samples.len() < self.config.required_samples_min {
            self.direction = TrendDirection::Inconclusive;
            return;
        }

        // using Kendall's Tau to find trend
        let kt = self.kendalls_tau();

        let has_required = self.samples.len() >= self.config.required_samples;
        self.direction = if kt > 0.0 && has_required {
            TrendDirection::Upward
        } else if kt < self.config.downward_trend_threshold
            && (has_required || self.span() > self.config.downward_trend_max_wait)
        {
            TrendDirection::Downward
        } else {
            TrendDirection::Inconclusive
        };
    }

    /// From the oldest to the newest sample. Go indexes both and would panic without a sample, but
    /// it asks only when there are fewer samples than required, which `prune` leaves at 1 or more.
    fn span(&self) -> i64 {
        match (self.samples.first(), self.samples.last()) {
            (Some(first), Some(last)) => last.at.saturating_sub(first.at),
            _ => 0,
        }
    }

    // trenddetector.go:255-274
    /// Private in Go. The recorded cases compare it.
    #[doc(hidden)]
    #[must_use]
    pub fn kendalls_tau(&self) -> f64 {
        let mut concordant_pairs: u64 = 0;
        let mut discordant_pairs: u64 = 0;

        for (i, first) in self.samples.iter().enumerate() {
            for second in self.samples.iter().skip(i.saturating_add(1)) {
                if first.value < second.value {
                    concordant_pairs = concordant_pairs.wrapping_add(1);
                } else if first.value > second.value {
                    discordant_pairs = discordant_pairs.wrapping_add(1);
                }
            }
        }

        if concordant_pairs.wrapping_add(discordant_pairs) == 0 {
            return 0.0;
        }

        // Integer to float rounds to the nearest even in both languages
        (concordant_pairs as f64 - discordant_pairs as f64)
            / (concordant_pairs as f64 + discordant_pairs as f64)
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> TrendDetectorState<T> {
        TrendDetectorState {
            config: self.config,
            start_time: self.start_time,
            num_samples: self.num_samples,
            samples: self.samples.clone(),
            lowest_value: self.lowest_value,
            highest_value: self.highest_value,
            direction: self.direction,
        }
    }
}

#[cfg(test)]
#[path = "trenddetector_tests.rs"]
mod tests;
