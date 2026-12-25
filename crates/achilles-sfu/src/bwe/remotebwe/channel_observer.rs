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
// Rust port of pkg/sfu/bwe/remotebwe/channel_observer.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, and the time is an argument.

//! Watches one channel: the trend of the estimates the browser sends and the share of repeated NACKs.
//!
//! Left out because only log lines use them: `channelTrend.String` (`:37-48`),
//! `channelCongestionReason.String` (`:60-71`), `MarshalLogObject` (`:187-200`), and the `Name` and
//! the logger (`:112-119`).

use super::nack_tracker::{
    DEFAULT_NACK_TRACKER_CONFIG_NON_PROBE, DEFAULT_NACK_TRACKER_CONFIG_PROBE, NackTracker,
    NackTrackerConfig, NackTrackerState,
};
use crate::ccutils::trenddetector::{
    TrendDetector, TrendDetectorConfig, TrendDetectorState, TrendDirection,
};
use crate::packet::MonoNanos;

// channel_observer.go:29-35
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChannelTrend {
    #[default]
    Inconclusive,
    Clearing,
    Congesting,
}

// channel_observer.go:52-58
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChannelCongestionReason {
    #[default]
    None,
    Estimate,
    Loss,
}

// channel_observer.go:75-78
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChannelObserverConfig {
    pub estimate: TrendDetectorConfig,
    pub nack: NackTrackerConfig,
}

// channel_observer.go:81-88
pub const DEFAULT_TREND_DETECTOR_CONFIG_PROBE: TrendDetectorConfig = TrendDetectorConfig {
    required_samples: 3,
    required_samples_min: 3,
    downward_trend_threshold: 0.0,
    downward_trend_max_wait: 5_000_000_000,
    collapse_threshold: 0,
    validity_window: 10_000_000_000,
};

// channel_observer.go:90-93
pub const DEFAULT_CHANNEL_OBSERVER_CONFIG_PROBE: ChannelObserverConfig = ChannelObserverConfig {
    estimate: DEFAULT_TREND_DETECTOR_CONFIG_PROBE,
    nack: DEFAULT_NACK_TRACKER_CONFIG_PROBE,
};

// channel_observer.go:95-102
pub const DEFAULT_TREND_DETECTOR_CONFIG_NON_PROBE: TrendDetectorConfig = TrendDetectorConfig {
    required_samples: 12,
    required_samples_min: 8,
    downward_trend_threshold: -0.6,
    downward_trend_max_wait: 5_000_000_000,
    collapse_threshold: 500_000_000,
    validity_window: 10_000_000_000,
};

// channel_observer.go:104-107
pub const DEFAULT_CHANNEL_OBSERVER_CONFIG_NON_PROBE: ChannelObserverConfig =
    ChannelObserverConfig {
        estimate: DEFAULT_TREND_DETECTOR_CONFIG_NON_PROBE,
        nack: DEFAULT_NACK_TRACKER_CONFIG_NON_PROBE,
    };

// channel_observer.go:117-123
#[derive(Debug, Clone)]
pub struct ChannelObserver {
    config: ChannelObserverConfig,

    estimate_trend: TrendDetector<i64>,
    nack_tracker: NackTracker,
}

/// Every field of the Go struct, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq)]
pub struct ChannelObserverState {
    pub config: ChannelObserverConfig,
    pub estimate_trend: TrendDetectorState<i64>,
    pub nack_tracker: NackTrackerState,
}

impl ChannelObserver {
    // channel_observer.go:125-140
    #[must_use]
    pub fn new(config: ChannelObserverConfig, now: MonoNanos) -> Self {
        Self {
            config,
            estimate_trend: TrendDetector::new(config.estimate, now),
            nack_tracker: NackTracker::new(config.nack),
        }
    }

    // channel_observer.go:142-144
    pub fn seed_estimate(&mut self, estimate: i64, now: MonoNanos) {
        self.estimate_trend.seed(estimate, now);
    }

    // channel_observer.go:146-148
    pub fn add_estimate(&mut self, estimate: i64, now: MonoNanos) {
        self.estimate_trend.add_value(estimate, now);
    }

    // channel_observer.go:150-152
    pub fn add_nack(&mut self, packets: u32, repeated_nacks: u32, now: MonoNanos) {
        self.nack_tracker.add(packets, repeated_nacks, now);
    }

    // channel_observer.go:154-156
    #[must_use]
    pub fn get_lowest_estimate(&self) -> i64 {
        self.estimate_trend.get_lowest()
    }

    // channel_observer.go:158-160
    #[must_use]
    pub fn get_highest_estimate(&self) -> i64 {
        self.estimate_trend.get_highest()
    }

    // channel_observer.go:162-164
    #[must_use]
    pub fn has_enough_estimate_samples(&self) -> bool {
        self.estimate_trend.has_enough_samples()
    }

    // channel_observer.go:166-168
    #[must_use]
    pub fn get_nack_ratio(&self) -> f64 {
        self.nack_tracker.get_ratio()
    }

    // channel_observer.go:170-185
    #[must_use]
    pub fn get_trend(&self, now: MonoNanos) -> (ChannelTrend, ChannelCongestionReason) {
        let estimate_direction = self.estimate_trend.get_direction();

        if estimate_direction == TrendDirection::Downward {
            return (ChannelTrend::Congesting, ChannelCongestionReason::Estimate);
        }
        if self.nack_tracker.is_triggered(now) {
            return (ChannelTrend::Congesting, ChannelCongestionReason::Loss);
        }
        if estimate_direction == TrendDirection::Upward {
            return (ChannelTrend::Clearing, ChannelCongestionReason::None);
        }

        (ChannelTrend::Inconclusive, ChannelCongestionReason::None)
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ChannelObserverState {
        ChannelObserverState {
            config: self.config,
            estimate_trend: self.estimate_trend.debug_state(),
            nack_tracker: self.nack_tracker.debug_state(),
        }
    }
}

#[cfg(test)]
#[path = "channel_observer_tests.rs"]
mod tests;
