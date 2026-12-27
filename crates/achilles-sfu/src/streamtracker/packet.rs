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

// Rust port of pkg/sfu/streamtracker/streamtracker_packet.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged.

use std::collections::BTreeMap;

use super::StreamStatusChange;

// streamtracker_packet.go:25-29
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct StreamTrackerPacketConfig {
    /// Number of samples needed per cycle.
    pub samples_required: u32,
    /// Number of cycles needed to be active.
    pub cycles_required: u32,
    /// Nanoseconds.
    pub cycle_duration: i64,
}

const fn config(
    samples_required: u32,
    cycles_required: u32,
    cycle_duration: i64,
) -> StreamTrackerPacketConfig {
    StreamTrackerPacketConfig {
        samples_required,
        cycles_required,
        cycle_duration,
    }
}

const HALF_SECOND: i64 = 500_000_000;
const TWO_SECONDS: i64 = 2_000_000_000;

// streamtracker_packet.go:32-46, DefaultStreamTrackerPacketConfigVideo
/// By spatial layer.
#[must_use]
pub fn default_stream_tracker_packet_config_video() -> BTreeMap<i32, StreamTrackerPacketConfig> {
    BTreeMap::from([
        (0, config(1, 4, HALF_SECOND)),
        (1, config(5, 20, HALF_SECOND)),
        (2, config(5, 20, HALF_SECOND)),
    ])
}

// streamtracker_packet.go:48-64, DefaultStreamTrackerPacketConfigScreenshare
/// By spatial layer.
#[must_use]
pub fn default_stream_tracker_packet_config_screenshare() -> BTreeMap<i32, StreamTrackerPacketConfig>
{
    BTreeMap::from([
        (0, config(1, 1, TWO_SECONDS)),
        (1, config(1, 1, TWO_SECONDS)),
        (2, config(1, 1, TWO_SECONDS)),
    ])
}

// streamtracker_packet.go:69-82
#[derive(Debug, Clone, Default)]
pub struct StreamTrackerPacket {
    config: StreamTrackerPacketConfig,

    /// Number of packets received since last check.
    count_since_last: u32,

    initialized: bool,

    cycle_count: u32,
}

/// Every field of the Go struct but the logger.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamTrackerPacketState {
    pub config: StreamTrackerPacketConfig,
    pub count_since_last: u32,
    pub initialized: bool,
    pub cycle_count: u32,
}

impl StreamTrackerPacket {
    // streamtracker_packet.go:84-88
    #[must_use]
    pub fn new(config: StreamTrackerPacketConfig) -> Self {
        Self {
            config,
            count_since_last: 0,
            initialized: false,
            cycle_count: 0,
        }
    }

    // streamtracker_packet.go:90-91
    pub(super) fn start(&mut self) {}

    // streamtracker_packet.go:93-94
    pub(super) fn stop(&mut self) {}

    // streamtracker_packet.go:96-101
    pub(super) fn reset(&mut self) {
        self.count_since_last = 0;
        self.cycle_count = 0;

        self.initialized = false;
    }

    // streamtracker_packet.go:103-105
    pub(super) fn get_check_interval(&self) -> i64 {
        self.config.cycle_duration
    }

    // streamtracker_packet.go:107-117
    pub(super) fn observe(&mut self, _has_marker: bool, _ts: u32) -> StreamStatusChange {
        if !self.initialized {
            // first packet
            self.initialized = true;
            self.count_since_last = 1;
            return StreamStatusChange::Active;
        }

        self.count_since_last = self.count_since_last.wrapping_add(1);
        StreamStatusChange::None
    }

    // streamtracker_packet.go:119-141
    pub(super) fn check_status(&mut self) -> StreamStatusChange {
        if !self.initialized {
            // should not be getting called when not initialized, but be safe
            return StreamStatusChange::None;
        }

        if self.count_since_last >= self.config.samples_required {
            self.cycle_count = self.cycle_count.wrapping_add(1);
        } else {
            self.cycle_count = 0;
        }

        let mut status_change = StreamStatusChange::None;
        if self.cycle_count == 0 {
            // no packets seen for a period, flip to stopped
            status_change = StreamStatusChange::Stopped;
        } else if self.cycle_count >= self.config.cycles_required {
            // packets seen for some time after resume, flip to active
            status_change = StreamStatusChange::Active;
        }

        self.count_since_last = 0;
        status_change
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> StreamTrackerPacketState {
        StreamTrackerPacketState {
            config: self.config,
            count_since_last: self.count_since_last,
            initialized: self.initialized,
            cycle_count: self.cycle_count,
        }
    }
}
