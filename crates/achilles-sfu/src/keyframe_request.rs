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

// Rust port of parts of pkg/sfu/downtrack.go, pkg/sfu/buffer/buffer_base.go, pkg/sfu/receiver_base.go and pkg/sfu/rtpstats/rtpstats_base_lite.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, the time is an argument, the caller drives the requester instead of a goroutine, what it does is returned, no lock.

//! How often the server may ask a publisher for a key frame.
//!
//! Two limits work one after the other. [`KeyFrameRequester`], one per subscribed video track, asks
//! again every one or two round trips until the forwarder is locked to the layer it wants.
//! [`PliThrottle`], one per published layer, lets only one request through per interval, however
//! many subscribers ask.
//!
//! # Left out
//!
//! - The request a subscriber's own PLI makes (`downtrack.go:2147-2160`). The caller asks
//!   [`PliThrottle::send_pli`] itself
//! - The requests a buffer makes on its own until a first key frame arrives (`seedKeyFrame`,
//!   `buffer_base.go:1824-1895`)
//! - The statistics of the requests (`UpdateLayerLockPliAndTime`, the count in
//!   `CheckAndUpdatePli`), and that stopped statistics refuse a request: a closed buffer is one the
//!   caller no longer has

use crate::buffer::INVALID_LAYER_SPATIAL;
use crate::packet::MonoNanos;

// downtrack.go:67-68
/// Milliseconds.
pub const KEY_FRAME_INTERVAL_MIN: u32 = 200;
/// Milliseconds.
pub const KEY_FRAME_INTERVAL_MAX: u32 = 1000;

// downtrack.go:985-988, getInterval
/// The wait before the next request, in nanoseconds, for a round trip time in milliseconds: two
/// round trips, at least 200 ms and at most 1000 ms.
#[must_use]
pub fn key_frame_interval(rtt: u32) -> i64 {
    // twice a round trip time above 2^31 wraps, as in Go
    let interval = rtt
        .wrapping_mul(2)
        .clamp(KEY_FRAME_INTERVAL_MIN, KEY_FRAME_INTERVAL_MAX);
    i64::from(interval).wrapping_mul(1_000_000)
}

/// What the requester asks the forwarder of its track.
pub trait LayerLock {
    /// `Forwarder.CheckSync` (`forwarder.go:1803-1808`): whether it is locked to the wanted layer,
    /// and the spatial layer to ask a key frame for.
    fn check_sync(&mut self) -> (bool, i32);
    /// `Forwarder.MaybeExpireAcquireGrace` (`forwarder.go:355-366`).
    fn maybe_expire_acquire_grace(&mut self, now: MonoNanos) -> bool;
    /// `Forwarder.NeedsPeriodicSyncCheck` (`forwarder.go:372-381`).
    fn needs_periodic_sync_check(&mut self) -> bool;
}

/// What one wake-up of the requester leads to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct KeyFrameWake {
    /// Ask the publisher for a key frame of this spatial layer, `Receiver.SendPLI(layer, false)`:
    /// through [`PliThrottle::send_pli`] of that layer.
    pub send_pli: Option<i32>,
    /// Go calls `OnAvailableLayersChanged` of the stream allocator, if there is one.
    pub available_layers_changed: bool,
}

/// The goroutine `keyFrameRequester` of a video `DownTrack`: its timer and its channel of one event.
#[derive(Debug, Clone, Default)]
pub struct KeyFrameRequester {
    /// When the goroutine wakes up next, `None` while it sleeps until an event.
    next_wake_up: Option<MonoNanos>,
    wakeups: u32,
    closed: bool,
}

/// What is left of the goroutine's state, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyFrameRequesterState {
    pub next_wake_up: Option<MonoNanos>,
    pub wakeups: u32,
    pub closed: bool,
}

impl KeyFrameRequester {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    // downtrack.go:969-982, postKeyFrameRequestEvent
    /// Something changed that can change the lock: wake up at once. Events that come before the
    /// wake-up are one, as in Go's channel of one. An event that comes when the timer is already due
    /// is one wake-up here with that timer. In Go it can be two, when the timer is taken first.
    pub fn post_event(&mut self, now: MonoNanos) {
        if !self.closed {
            self.next_wake_up = Some(self.next_wake_up.map_or(now, |at| at.min(now)));
        }
    }

    // downtrack.go:1612-1615
    pub fn close(&mut self) {
        self.closed = true;
        self.next_wake_up = None;
    }

    #[must_use]
    pub fn next_wake_up(&self) -> Option<MonoNanos> {
        self.next_wake_up
    }

    // downtrack.go:995-1032, one round of the loop
    /// Does the wake-up that is due at `now`, `None` when none is. `rtt` is the round trip time of
    /// the track in milliseconds, `writable` whether the track can send.
    ///
    /// Call it at [`KeyFrameRequester::next_wake_up`] and after [`KeyFrameRequester::post_event`].
    /// The next wait counts from `now`, as Go's timer counts from when its goroutine ran.
    #[must_use = "Go sends the request and tells the allocator"]
    pub fn process(
        &mut self,
        now: MonoNanos,
        rtt: u32,
        writable: bool,
        forwarder: &mut impl LayerLock,
    ) -> Option<KeyFrameWake> {
        self.next_wake_up.filter(|at| *at <= now)?;
        self.next_wake_up = None;
        self.wakeups = self.wakeups.wrapping_add(1);

        let (locked, layer) = forwarder.check_sync();
        let wanted = !locked && layer != INVALID_LAYER_SPATIAL;
        let send_pli = (wanted && writable).then_some(layer);

        // if the initial-acquisition grace expired without latching the requested layer, force a
        // re-allocation so the target falls back to the highest layer actually seen (rather than
        // stalling while waiting for a requested layer that never showed up)
        let available_layers_changed = forwarder.maybe_expire_acquire_grace(now);

        // Re-arm only while there is something to wait for: a requested layer that is not locked yet,
        // or a lock state that can change without an event. Once locked, sleep until the
        // next event so a locked track does not wake up every interval.
        if wanted || forwarder.needs_periodic_sync_check() {
            self.next_wake_up = now.checked_add(key_frame_interval(rtt));
        }

        Some(KeyFrameWake {
            send_pli,
            available_layers_changed,
        })
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> KeyFrameRequesterState {
        KeyFrameRequesterState {
            next_wake_up: self.next_wake_up,
            wakeups: self.wakeups,
            closed: self.closed,
        }
    }
}

// receiver_base.go:54-58
/// Nanoseconds between two requests for one layer, by the quality of the layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PliThrottleConfig {
    pub low_quality: i64,
    pub mid_quality: i64,
    pub high_quality: i64,
}

// receiver_base.go:60-66, DefaultPLIThrottleConfig
impl Default for PliThrottleConfig {
    fn default() -> Self {
        Self {
            low_quality: 500_000_000,
            mid_quality: 1_000_000_000,
            high_quality: 1_000_000_000,
        }
    }
}

impl PliThrottleConfig {
    // receiver_base.go:756-766
    #[must_use]
    pub fn duration_for_layer(&self, layer: i32) -> i64 {
        match layer {
            2 => self.high_quality,
            0 => self.low_quality,
            _ => self.mid_quality,
        }
    }
}

// buffer_base.go:276, the throttle of a new buffer
const BUFFER_PLI_THROTTLE: i64 = 500_000_000;

/// The request limit of one published layer: what `BufferBase` and its statistics hold of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PliThrottle {
    /// Nanoseconds.
    pli_throttle: i64,
    /// Go holds this time twice, in the buffer and in its statistics, and checks both. The two are
    /// set together, so they differ only by the time between Go's two readings of the clock. Here
    /// there is one time and one reading, so at the very end of an interval Go's second check can
    /// refuse a request that passes here.
    last_pli_at: MonoNanos,
}

/// What the requests of `BufferBase` hold, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PliThrottleState {
    pub pli_throttle: i64,
    pub last_pli_at: MonoNanos,
}

impl Default for PliThrottle {
    fn default() -> Self {
        Self {
            pli_throttle: BUFFER_PLI_THROTTLE,
            last_pli_at: 0,
        }
    }
}

impl PliThrottle {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    // receiver_base.go:767-769
    /// The throttle of the buffer of a spatial layer. A configured 0 leaves the buffer's own.
    #[must_use]
    pub fn for_layer(config: &PliThrottleConfig, layer: i32) -> Self {
        let mut throttle = Self::new();
        let duration = config.duration_for_layer(layer);
        if duration != 0 {
            throttle.set_pli_throttle(duration);
        }
        throttle
    }

    // buffer_base.go:709-714
    pub fn set_pli_throttle(&mut self, duration: i64) {
        self.pli_throttle = duration;
    }

    // buffer_base.go:508-509
    /// A new stream on the same buffer has no history.
    pub fn restart(&mut self) {
        self.last_pli_at = 0;
    }

    // buffer_base.go:716-747, and rtpstats_base_lite.go:252-261
    /// Whether to send the request to the publisher now. `force` passes the limit.
    ///
    /// `now` is compared as Go compares its clock: a buffer that never asked counts from time 0.
    #[must_use = "Go sends the request"]
    pub fn send_pli(&mut self, force: bool, now: MonoNanos) -> bool {
        if !force && now.wrapping_sub(self.last_pli_at) < self.pli_throttle {
            return false;
        }
        self.last_pli_at = now;
        true
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> PliThrottleState {
        PliThrottleState {
            pli_throttle: self.pli_throttle,
            last_pli_at: self.last_pli_at,
        }
    }
}

#[cfg(test)]
#[path = "keyframe_request_tests.rs"]
mod tests;
