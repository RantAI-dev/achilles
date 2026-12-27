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

// Rust port of pkg/sfu/streamtracker/streamtracker.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: a bitrate report with an interval of 0 or less is skipped, of two ticks at the same instant the status one runs first, nothing is logged, the time is an argument, the caller drives the tracker instead of a goroutine, the listener's calls are returned, no lock.

//! One layer's tracker.
//!
//! # Difference from LiveKit
//!
//! In Go the first packet starts a goroutine with two tickers, one that checks the status and one
//! that reports the bitrate (`:263-289`). Here the caller does the waking up, see
//! [`StreamTracker::process`]. Go ends a goroutine that was made stale only at its next tick, where
//! it does nothing, so the port forgets the tickers at once. A ticker with an interval of 0 or less
//! ends the Go process. Here it never ticks.
//!
//! Left out: `OnStatusChanged` and `OnBitrateAvailable` (`:87-93`), which set the listener. Its
//! calls are returned.

use crate::buffer::DEFAULT_MAX_LAYER_TEMPORAL;
use crate::ccutils::go_convert::{duration_seconds, go_int64};
use crate::packet::MonoNanos;

use super::StreamStatusChange;
use super::packet::{StreamTrackerPacket, StreamTrackerPacketState};

/// `buffer.DefaultMaxLayerTemporal + 1`, the length of the two arrays by temporal layer.
const TEMPORAL_LAYERS: usize = 4;
const _: () = assert!(DEFAULT_MAX_LAYER_TEMPORAL == 3);

// streamtracker.go:29-46
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StreamStatus {
    #[default]
    Stopped,
    Active,
}

impl std::fmt::Display for StreamStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Stopped => "stopped",
            Self::Active => "active",
        })
    }
}

// streamtracker.go:50-55
#[derive(Debug, Clone)]
pub struct StreamTrackerParams {
    pub stream_tracker_impl: StreamTrackerPacket,
    /// Nanoseconds.
    pub bitrate_report_interval: i64,
}

/// A call Go makes to one of the two listener functions, with the time it makes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrackerEvent {
    pub at: MonoNanos,
    pub call: TrackerCall,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackerCall {
    /// `onStatusChanged`.
    StatusChanged(StreamStatus),
    /// `onBitrateAvailable`.
    BitrateAvailable,
}

/// What Go logs as a warning.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counters {
    /// `:208-217`, a packet with a temporal layer above the highest.
    pub invalid_temporal_layer: u64,
}

/// The two tickers of Go's goroutine: when each ticks next, `None` for one that never does.
#[derive(Debug, Clone, Copy)]
struct Worker {
    next_status: Option<MonoNanos>,
    next_bitrate: Option<MonoNanos>,
}

/// When a ticker ticks after `now`. A tick past the last time there is never comes.
fn next_tick(now: MonoNanos, interval: i64) -> Option<MonoNanos> {
    if interval <= 0 {
        return None;
    }
    now.checked_add(interval)
}

// streamtracker.go:57-78
/// Every function that takes the time, which never goes back, first does what was due up to and
/// including it. After any call that changes something, take the listener's calls with
/// [`StreamTracker::process`].
#[derive(Debug, Clone)]
pub struct StreamTracker {
    params: StreamTrackerParams,

    paused: bool,
    generation: u32,

    status: StreamStatus,
    last_notified_status: StreamStatus,

    /// `None` is Go's zero time.
    last_bitrate_report: Option<MonoNanos>,
    bytes_for_bitrate: [i64; TEMPORAL_LAYERS],
    bitrate: [i64; TEMPORAL_LAYERS],

    is_stopped: bool,

    /// Go's goroutine of the current generation, `None` when there is none.
    worker: Option<Worker>,
    /// What the listener heard since the last [`StreamTracker::process`].
    events: Vec<TrackerEvent>,
    counters: Counters,
}

/// Every field of the Go struct but the lock, the logger and the listener, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamTrackerState {
    pub stream_tracker_impl: StreamTrackerPacketState,
    pub bitrate_report_interval: i64,
    pub paused: bool,
    pub generation: u32,
    pub status: StreamStatus,
    pub last_notified_status: StreamStatus,
    pub last_bitrate_report: Option<MonoNanos>,
    pub bytes_for_bitrate: [i64; TEMPORAL_LAYERS],
    pub bitrate: [i64; TEMPORAL_LAYERS],
    pub is_stopped: bool,
}

impl StreamTracker {
    // streamtracker.go:80-85
    #[must_use]
    pub fn new(params: StreamTrackerParams) -> Self {
        Self {
            params,
            paused: false,
            generation: 0,
            status: StreamStatus::Stopped,
            last_notified_status: StreamStatus::Stopped,
            last_bitrate_report: None,
            bytes_for_bitrate: [0; TEMPORAL_LAYERS],
            bitrate: [0; TEMPORAL_LAYERS],
            is_stopped: false,
            worker: None,
            events: Vec::new(),
            counters: Counters::default(),
        }
    }

    // streamtracker.go:95-100
    /// As of the last call that took the time.
    #[must_use]
    pub fn status(&self) -> StreamStatus {
        self.status
    }

    // streamtracker.go:102-104
    fn set_status_locked(&mut self, status: StreamStatus) {
        self.status = status;
    }

    // streamtracker.go:106-120
    fn maybe_notify_status(&mut self, at: MonoNanos) {
        if self.status != self.last_notified_status {
            self.last_notified_status = self.status;
            self.events.push(TrackerEvent {
                at,
                call: TrackerCall::StatusChanged(self.status),
            });
        }
    }

    // streamtracker.go:122-127
    pub fn start(&mut self) {
        self.params.stream_tracker_impl.start();
    }

    // streamtracker.go:129-142
    pub fn stop(&mut self, now: MonoNanos) {
        self.wake_up_until(now);

        if self.is_stopped {
            return;
        }
        self.is_stopped = true;

        // bump generation to trigger exit of worker
        self.bump_generation();

        self.params.stream_tracker_impl.stop();
    }

    // streamtracker.go:144-155
    pub fn reset(&mut self, now: MonoNanos) {
        self.wake_up_until(now);

        if self.is_stopped {
            return;
        }

        self.reset_locked();

        self.maybe_notify_status(now);
    }

    // streamtracker.go:157-171
    fn reset_locked(&mut self) {
        // bump generation to trigger exit of current worker
        self.bump_generation();

        self.set_status_locked(StreamStatus::Stopped);

        self.bytes_for_bitrate = [0; TEMPORAL_LAYERS];
        self.bitrate = [0; TEMPORAL_LAYERS];

        self.params.stream_tracker_impl.reset();
    }

    fn bump_generation(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.worker = None;
    }

    // streamtracker.go:173-191
    pub fn set_paused(&mut self, paused: bool, now: MonoNanos) {
        self.wake_up_until(now);

        if self.paused == paused {
            return;
        }
        self.paused = paused;
        if paused {
            // bump generation to trigger exit of current worker
            self.bump_generation();

            self.set_status_locked(StreamStatus::Stopped);
        } else {
            self.reset_locked();
        }

        self.maybe_notify_status(now);
    }

    // streamtracker.go:193-224
    /// A packet of this layer arrived: its temporal layer, its size with the header, the size of its
    /// payload, its marker bit and its timestamp.
    pub fn observe(
        &mut self,
        now: MonoNanos,
        temporal_layer: i32,
        pkt_size: usize,
        payload_size: usize,
        has_marker: bool,
        ts: u32,
    ) {
        self.wake_up_until(now);

        if self.is_stopped || self.paused || payload_size == 0 {
            return;
        }

        let status_change = self.params.stream_tracker_impl.observe(has_marker, ts);
        if status_change == StreamStatusChange::Active {
            self.set_status_locked(StreamStatus::Active);
            self.last_bitrate_report = Some(now);

            self.start_worker(now);
        }

        // below 0 is dropped without a word
        if let Ok(layer) = usize::try_from(temporal_layer) {
            if let Some(bytes) = self.bytes_for_bitrate.get_mut(layer) {
                // no packet is near the limit of `i64`
                *bytes = bytes.wrapping_add(i64::try_from(pkt_size).unwrap_or(i64::MAX));
            } else {
                self.counters.invalid_temporal_layer =
                    self.counters.invalid_temporal_layer.saturating_add(1);
            }
        }

        if status_change != StreamStatusChange::None {
            self.maybe_notify_status(now);
        }
    }

    // streamtracker.go:226-259
    /// The bitrate of each temporal layer with that of the lower ones added, in bits per second.
    #[must_use]
    pub fn bitrate_temporal_cumulative(&self) -> [i64; TEMPORAL_LAYERS] {
        // copy and process
        let mut brs = self.bitrate;

        let mut upper: &mut [i64] = &mut brs;
        while let Some((top, lower)) = upper.split_last_mut() {
            if *top != 0 {
                for br in lower.iter().rev() {
                    *top = top.wrapping_add(*br);
                }
            }
            upper = lower;
        }

        // clear higher layers
        let mut gap = false;
        for br in &mut brs {
            if gap {
                *br = 0;
            }
            gap = gap || *br == 0;
        }

        brs
    }

    // streamtracker.go:263-267, `go s.worker(..)` and its two new tickers
    fn start_worker(&mut self, now: MonoNanos) {
        self.worker = Some(Worker {
            next_status: next_tick(now, self.params.stream_tracker_impl.get_check_interval()),
            next_bitrate: next_tick(now, self.params.bitrate_report_interval),
        });
    }

    // streamtracker.go:269-288, the loop of the worker
    /// Every tick up to and including `now`, each at its own time.
    ///
    /// # Difference from LiveKit
    ///
    /// When both tickers tick at the same instant Go picks one of the two at random. Here the status
    /// is checked first, then the bitrate is reported.
    fn wake_up_until(&mut self, now: MonoNanos) {
        while let Some(mut worker) = self.worker {
            let due = [worker.next_status, worker.next_bitrate]
                .into_iter()
                .flatten()
                .min()
                .filter(|at| *at <= now);
            let Some(at) = due else {
                break;
            };

            if worker.next_status == Some(at) {
                worker.next_status =
                    next_tick(at, self.params.stream_tracker_impl.get_check_interval());
                self.worker = Some(worker);
                self.update_status(at);
            } else {
                worker.next_bitrate = next_tick(at, self.params.bitrate_report_interval);
                self.worker = Some(worker);
                self.bitrate_report(at);
            }
        }
    }

    // streamtracker.go:291-302
    fn update_status(&mut self, at: MonoNanos) {
        match self.params.stream_tracker_impl.check_status() {
            StreamStatusChange::Stopped => self.set_status_locked(StreamStatus::Stopped),
            StreamStatusChange::Active => self.set_status_locked(StreamStatus::Active),
            StreamStatusChange::None => {}
        }

        self.maybe_notify_status(at);
    }

    // streamtracker.go:304-320
    /// # Difference from LiveKit
    ///
    /// A report with an interval of 0 or less is skipped. Go's ticker never gives one.
    fn bitrate_report(&mut self, at: MonoNanos) {
        // run this even if paused to drain out bitrate if there are no packets coming in
        // Go's `Sub` stops at the longest duration, also from its zero time
        let diff = self
            .last_bitrate_report
            .map_or(i64::MAX, |last| at.saturating_sub(last));
        if diff <= 0 {
            return;
        }
        self.last_bitrate_report = Some(at);

        let mut bitrate_availability_changed = false;
        for (current, bytes) in self.bitrate.iter_mut().zip(&mut self.bytes_for_bitrate) {
            let bitrate = go_int64(bytes.wrapping_mul(8) as f64 / duration_seconds(diff));
            if (*current == 0 && bitrate > 0) || (*current > 0 && bitrate == 0) {
                bitrate_availability_changed = true;
            }
            *current = bitrate;
            *bytes = 0;
        }

        if bitrate_availability_changed {
            self.events.push(TrackerEvent {
                at,
                call: TrackerCall::BitrateAvailable,
            });
        }
    }

    /// When Go's goroutine ticks next, `None` when there is no goroutine or it never ticks. It goes
    /// on ticking while the layer is stopped, until a pause, a reset or a stop.
    #[must_use]
    pub fn next_wake_up(&self) -> Option<MonoNanos> {
        self.worker.and_then(|worker| {
            [worker.next_status, worker.next_bitrate]
                .into_iter()
                .flatten()
                .min()
        })
    }

    /// Does every tick up to and including `now`, and returns the calls to the listener since the
    /// last time, in order and each with its own time.
    ///
    /// Call it at [`StreamTracker::next_wake_up`] and after every call that changes something.
    #[must_use = "Go tells its listener about these"]
    pub fn process(&mut self, now: MonoNanos) -> Vec<TrackerEvent> {
        self.wake_up_until(now);

        std::mem::take(&mut self.events)
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> StreamTrackerState {
        StreamTrackerState {
            stream_tracker_impl: self.params.stream_tracker_impl.debug_state(),
            bitrate_report_interval: self.params.bitrate_report_interval,
            paused: self.paused,
            generation: self.generation,
            status: self.status,
            last_notified_status: self.last_notified_status,
            last_bitrate_report: self.last_bitrate_report,
            bytes_for_bitrate: self.bytes_for_bitrate,
            bitrate: self.bitrate,
            is_stopped: self.is_stopped,
        }
    }
}

#[cfg(test)]
#[path = "packet_tests.rs"]
mod packet_tests;

#[cfg(test)]
#[path = "streamtracker_tests.rs"]
mod tests;
