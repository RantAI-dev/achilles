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
// Rust port of pkg/sfu/ccutils/prober.go at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, the time is an argument, the caller drives the prober instead of a goroutine, the listener's calls are returned, no lock, one runner (see below). The clusters are in prober_cluster.rs.

//! Says when to send how many probe bytes, to find out whether a link carries more than it does now.
//!
//! # Difference from LiveKit
//!
//! In Go the first cluster starts a goroutine that wakes up every 10 ms until no cluster is left.
//! Here the caller does the waking up, see [`Prober::process`]. When the last cluster goes away, by
//! `reset` or `cluster_done`, Go's goroutine sleeps on until its next wake-up and only then ends. A
//! cluster added in that time, at most 10 ms, starts a second goroutine next to the first, and both
//! send for it. The port keeps one runner: the new cluster takes the place of the old wake-up.
//!
//! Left out because only log lines use them: `ProbeClusterMode.String` (`:321-330`) and the
//! `MarshalLogObject` of `ProbeClusterGoal` (`:342-349`), `ProbeClusterResult` (`:380-394`),
//! `ProbeClusterInfo` (`:407-413`), `bucket` (`:422-426`) and `Cluster` (`:581-594`). No function
//! here counts anything, because Go logs no warning or error in this file.
//!
//! # Design, from LiveKit
//!
//! Probing is used to check for existence of excess channel capacity.
//! This is especially useful in the downstream direction of SFU.
//! SFU forwards audio/video streams from one or more publishers to
//! all the subscribers. But, the downstream channel of a subscriber
//! may not be big enough to carry all the streams. It is also a time
//! varying quantity.
//!
//! When there is not enough capacity, some streams will be paused.
//! To resume a stream, SFU would need to know that the channel has
//! enough capacity. That's where probing comes in. When conditions
//! are favorable, SFU can send probe packets so that the bandwidth
//! estimator has more data to estimate available channel capacity
//! better.
//! NOTE: What defines `favorable conditions` is implementation dependent.
//!
//! There are two options for probing
//!   - Use padding only RTP packets: This one is preferable as
//!     probe rate can be controlled more tightly.
//!   - Resume a paused stream or forward a higher spatial layer:
//!     Have to find a stream at probing rate. Also, a stream could
//!     get a key frame unexpectedly boosting rate in the probing
//!     window.
//!
//! The strategy used depends on stream allocator implementation.
//! This module can be used if the stream allocator decides to use
//! padding only RTP packets for probing purposes.
//!
//! Implementation:
//! There are a couple of options
//!   - Check prober in the forwarding path (pull from prober).
//!     This is preferred for scalability reasons. But, this
//!     suffers from not being able to probe when all streams
//!     are paused (could be due to downstream bandwidth
//!     constraints or the corresponding upstream tracks may
//!     have paused due to upstream bandwidth constraints).
//!     Another issue is not being able to have tight control on
//!     probing window boundary as the packet forwarding path
//!     may not have a packet to forward. But, it should not
//!     be a major concern as long as some stream(s) is/are
//!     forwarded as there should be a packet at least every
//!     60 ms or so (forwarding only one stream at 15 fps).
//!     Usually, it will be serviced much more frequently when
//!     there are multiple streams getting forwarded.
//!   - Run it a go routine. But, that would have to wake up
//!     very often to prevent bunching up of probe
//!     packets. So, a scalability concern as there is one prober
//!     per subscriber peer connection. But, probe windows
//!     should be very short (of the order of 100s of ms).
//!     So, this approach might be fine.
//!
//! The implementation here follows the second approach of using a
//! go routine.
//!
//! Pacing:
//! ------
//! Ideally, the subscriber peer connection should have a pacer which
//! trickles data out at the estimated channel capacity rate (and
//! estimated channel capacity + probing rate when actively probing).
//!
//! But, there a few significant challenges
//!  1. Pacer will require buffering of forwarded packets. That means
//!     more memory, more CPU (have to make copy of packets) and
//!     more latency in the media stream.
//!  2. Scalability concern as SFU may be handling hundreds of
//!     subscriber peer connections and each one processing the pacing
//!     loop at 5ms interval will add up.
//!
//! So, this module assumes that pacing is inherently provided by the
//! publishers for media streams. That is a reasonable assumption given
//! that publishing clients will run their own pacer and pacing data out
//! at a steady rate.
//!
//! A further assumption is that if there are multiple publishers for
//! a subscriber peer connection, all the publishers are not pacing
//! in sync, i.e. each publisher's pacer is completely independent
//! and SFU will be receiving the media packets with a good spread and
//! not clumped together.
//!
//! Given those assumptions, this module monitors media send rate and
//! adjusts probing packet sends accordingly. Although the probing may
//! have a high enough wake up frequency, it is for short windows.
//! For example, probing at 5 Mbps for 1/2 second and sending 1000 byte
//! probe per iteration will wake up every 1.6 ms. That is very high,
//! but should last for 1/2 second or so.
//!
//! ```text
//! 5 Mbps over 1/2 second = 2.5 Mbps
//! 2.5 Mbps = 312500 bytes = 313 probes at 1000 byte probes
//! 313 probes over 1/2 second = 1.6 ms between probes
//! ```
//!
//! A few things to note
//!  1. When a probe cluster is added, the expected media rate is provided.
//!     So, the wake-up interval takes that into account. For example,
//!     if probing at 5 Mbps for 1/2 second and if 4 Mbps of it is expected
//!     to be provided by media traffic, the wake-up interval becomes 8 ms.
//!  2. The amount of probing should actually be capped at some value to
//!     avoid too much self-induced congestion. It maybe something like 500 kbps.
//!     That will increase the wake-up interval to 16 ms in the above example.
//!  3. In practice, the probing interval may also be shorter. Typically,
//!     it can be run for 2 - 3 RTTs to get a good measurement. For
//!     the longest hauls, RTT could be 250 ms or so leading to the probing
//!     window being long(ish). But, RTT should be much shorter especially if
//!     the subscriber peer connection of the client is able to connect to
//!     the nearest data center.

use std::collections::VecDeque;

use super::go_convert::duration_seconds;
use super::prober_cluster::{Cluster, ClusterState};
use crate::packet::MonoNanos;

// prober.go:136-139
/// A call Go makes to its `ProberListener`, with the time it makes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProberEvent {
    pub at: MonoNanos,
    pub call: ProberCall,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProberCall {
    /// `OnProbeClusterSwitch`: this cluster is the active one from now on.
    ProbeClusterSwitch(ProbeClusterInfo),
    /// `OnSendProbe`: send at least this many bytes, and tell [`Prober::probes_sent`].
    SendProbe(i64),
}

// prober.go:146-154
/// Every function takes the time, which never goes back, and first does what was due up to and
/// including it. After any call that changes something, take the listener's calls with
/// [`Prober::process`].
#[derive(Debug, Clone, Default)]
pub struct Prober {
    cluster_id: u32,

    clusters: VecDeque<Cluster>,
    /// Go has a pointer `activeCluster`. It is nil or the front cluster, never another one.
    front_is_active: bool,

    /// When Go's goroutine runs its loop again, `None` when there is no goroutine.
    next_wake_up: Option<MonoNanos>,
    /// What the listener heard since the last [`Prober::process`].
    events: Vec<ProberEvent>,
}

/// Every field of the Go struct but the lock and the listener, for the tests.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProberState {
    pub cluster_id: u32,
    pub clusters: Vec<ClusterState>,
    pub active_cluster: Option<ProbeClusterId>,
}

impl Prober {
    // prober.go:156-162
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    // prober.go:164-169
    #[must_use]
    pub fn is_running(&mut self, now: MonoNanos) -> bool {
        self.wake_up_until(now);

        !self.clusters.is_empty()
    }

    /// Whether a call to the listener waits for [`Prober::process`].
    #[cfg(test)]
    pub(crate) fn has_events(&self) -> bool {
        !self.events.is_empty()
    }

    // prober.go:171-182
    pub fn reset(&mut self, info: &ProbeClusterInfo, now: MonoNanos) {
        self.wake_up_until(now);

        // As in Go. The cluster goes away right after it, so nothing sees the result
        if self.front_is_active
            && let Some(active_cluster) = self.clusters.front_mut()
            && active_cluster.id() == info.id
        {
            active_cluster.mark_completed(info.result);
        }

        self.clusters.clear();
        self.front_is_active = false;
    }

    // prober.go:184-196
    /// Gives [`PROBE_CLUSTER_INFO_INVALID`] when nothing is wanted. It gives the same, and adds
    /// nothing, for a duration so long that there is no memory for its buckets, where the Go
    /// process ends.
    pub fn add_cluster(
        &mut self,
        mode: ProbeClusterMode,
        pcg: ProbeClusterGoal,
        now: MonoNanos,
    ) -> ProbeClusterInfo {
        self.wake_up_until(now);

        if pcg.desired_bps <= 0 {
            return PROBE_CLUSTER_INFO_INVALID;
        }

        let cluster_id = self.cluster_id.wrapping_add(1);
        let Some(cluster) = Cluster::new(ProbeClusterId(cluster_id), mode, pcg, now) else {
            return PROBE_CLUSTER_INFO_INVALID;
        };
        self.cluster_id = cluster_id;
        let info = cluster.info();

        self.push_back_cluster_and_maybe_start(cluster, now);

        info
    }

    // prober.go:198-205
    pub fn probes_sent(&mut self, bytes_sent: i64, now: MonoNanos) {
        self.wake_up_until(now);

        if let Some(cluster) = self.get_front_cluster(now) {
            cluster.probes_sent(bytes_sent);
        }
    }

    // prober.go:207-218
    pub fn cluster_done(&mut self, info: &ProbeClusterInfo, now: MonoNanos) {
        self.wake_up_until(now);

        if let Some(cluster) = self.get_front_cluster(now)
            && cluster.id() == info.id
        {
            // As in Go. The cluster goes away right after it, so nothing sees the result
            cluster.mark_completed(info.result);
            self.pop_front_cluster();
        }
    }

    // prober.go:220-229
    #[must_use]
    pub fn get_active_cluster_id(&mut self, now: MonoNanos) -> ProbeClusterId {
        self.wake_up_until(now);

        self.active_cluster_id().unwrap_or(PROBE_CLUSTER_ID_INVALID)
    }

    fn active_cluster_id(&self) -> Option<ProbeClusterId> {
        self.clusters
            .front()
            .filter(|_| self.front_is_active)
            .map(Cluster::id)
    }

    // prober.go:231-246, and :514-518 for the listener's call
    /// The active cluster. Without one the front cluster becomes it, and the listener hears so, also
    /// when a call from outside asks before the goroutine does.
    fn get_front_cluster(&mut self, now: MonoNanos) -> Option<&mut Cluster> {
        let cluster = self.clusters.front_mut()?;
        if !self.front_is_active {
            self.front_is_active = true;
            self.events.push(ProberEvent {
                at: now,
                call: ProberCall::ProbeClusterSwitch(cluster.info()),
            });
        }
        Some(cluster)
    }

    // prober.go:248-266
    /// Go passes the cluster to remove, which here is always the active one and so the front one.
    fn pop_front_cluster(&mut self) {
        self.clusters.pop_front();
        self.front_is_active = false;
    }

    // prober.go:268-276
    fn push_back_cluster_and_maybe_start(&mut self, cluster: Cluster, now: MonoNanos) {
        self.clusters.push_back(cluster);

        if self.clusters.len() == 1 {
            // `go p.run()`, whose first round comes at once
            self.next_wake_up = Some(now);
        }
    }

    // prober.go:278-296
    /// One wake-up of Go's goroutine: the body of its loop up to the wait. Gives the length of the
    /// wait, or `None` when the goroutine ends.
    ///
    /// Go makes a ticker of 100 ms, but every round calls `ticker.Reset(sleepDuration)` before it
    /// waits. `Reset` stops the ticker and sets its period, and the next tick comes after the new
    /// period has passed. Since Go 1.23 no tick from before the `Reset` can arrive after it, and
    /// the module says `go 1.26.9`. So the 100 ms never pass, also not before the first round, which
    /// has no wait in front of it. A round that finds its cluster complete goes on with the next one
    /// at the same instant. Every other round is followed by exactly the time `Process` returned,
    /// always 10 ms, counted from the instant of the round, because the round itself takes no time.
    fn run_round(&mut self, now: MonoNanos) -> Option<i64> {
        loop {
            let (sleep_duration, bytes_to_send) = self.get_front_cluster(now)?.process(now);
            if bytes_to_send != 0 {
                self.events.push(ProberEvent {
                    at: now,
                    call: ProberCall::SendProbe(bytes_to_send),
                });
            }

            if sleep_duration == 0 {
                self.pop_front_cluster();
                continue;
            }

            return Some(sleep_duration);
        }
    }

    /// Every wake-up up to and including `now`, each at its own time.
    fn wake_up_until(&mut self, now: MonoNanos) {
        while let Some(at) = self.next_wake_up.filter(|at| *at <= now) {
            // A wake-up past the last time there is never comes
            self.next_wake_up = self
                .run_round(at)
                .and_then(|sleep_duration| at.checked_add(sleep_duration));
        }
    }

    /// When Go's goroutine wakes up next, `None` when there is none. The time of the call itself
    /// right after a cluster was added to an empty prober, because the goroutine starts at once.
    ///
    /// After the last cluster went away this is the wake-up at which Go's goroutine ends. Nothing
    /// is lost when the caller skips that one.
    #[must_use]
    pub fn next_wake_up(&self) -> Option<MonoNanos> {
        self.next_wake_up
    }

    /// Does every wake-up of Go's goroutine up to and including `now`, and returns the calls to the
    /// listener since the last time, in order and each with its own time.
    ///
    /// Call it at [`Prober::next_wake_up`] and after every call that changes something: `probes_sent`
    /// and `cluster_done` can make the next cluster the active one, which the listener has to hear.
    /// Calling it later or more often changes neither the calls nor their times.
    #[must_use = "Go tells its listener about these"]
    pub fn process(&mut self, now: MonoNanos) -> Vec<ProberEvent> {
        self.wake_up_until(now);

        std::mem::take(&mut self.events)
    }

    /// As [`Prober::process`] for a caller that may be late, as Go's goroutine is when it does not
    /// get to run: the ticker holds one tick, so all the wake-ups missed are one round, at `now`, and
    /// the next one comes a whole wait after it (prober.go:282-295).
    #[must_use = "Go tells its listener about these"]
    pub(crate) fn process_late(&mut self, now: MonoNanos) -> Vec<ProberEvent> {
        if self.next_wake_up.is_some_and(|at| at <= now) {
            self.next_wake_up = self
                .run_round(now)
                .and_then(|sleep_duration| now.checked_add(sleep_duration));
        }

        std::mem::take(&mut self.events)
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ProberState {
        ProberState {
            cluster_id: self.cluster_id,
            clusters: self.clusters.iter().map(Cluster::debug_state).collect(),
            active_cluster: self.active_cluster_id(),
        }
    }
}

// prober.go:300
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct ProbeClusterId(pub u32);

// prober.go:303
pub const PROBE_CLUSTER_ID_INVALID: ProbeClusterId = ProbeClusterId(0);

// prober.go:314-319
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProbeClusterMode {
    #[default]
    Uniform,
    LinearChirp,
}

// prober.go:334-340
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProbeClusterGoal {
    pub available_bandwidth_bps: i64,
    pub expected_usage_bps: i64,
    pub desired_bps: i64,
    /// Nanoseconds.
    pub duration: i64,
    /// The prober computes it and ignores what the caller put here.
    pub desired_bytes: i64,
}

// prober.go:351-361
/// The two times are `None` where Go has 0 for "not set".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProbeClusterResult {
    pub start_time: Option<MonoNanos>,
    pub end_time: Option<MonoNanos>,
    pub packets_probe: i64,
    pub bytes_probe: i64,
    pub packets_non_probe_primary: i64,
    pub bytes_non_probe_primary: i64,
    pub packets_non_probe_rtx: i64,
    pub bytes_non_probe_rtx: i64,
    pub is_completed: bool,
}

impl ProbeClusterResult {
    // prober.go:363-365
    #[must_use]
    pub fn bytes(&self) -> i64 {
        self.bytes_probe
            .wrapping_add(self.bytes_non_probe_primary)
            .wrapping_add(self.bytes_non_probe_rtx)
    }

    // prober.go:367-369
    /// Nanoseconds. A time that is not set counts as 0, as in Go.
    #[must_use]
    pub fn duration(&self) -> i64 {
        self.end_time
            .unwrap_or(0)
            .wrapping_sub(self.start_time.unwrap_or(0))
    }

    // prober.go:371-378
    /// Bits per second, 0 when no time passed.
    #[must_use]
    pub fn bitrate(&self) -> f64 {
        let duration = duration_seconds(self.duration());
        if duration != 0.0 {
            return self.bytes().wrapping_mul(8) as f64 / duration;
        }

        0.0
    }
}

// prober.go:396-401
/// The default is [`PROBE_CLUSTER_INFO_INVALID`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProbeClusterInfo {
    pub id: ProbeClusterId,
    pub created_at: Option<MonoNanos>,
    pub goal: ProbeClusterGoal,
    pub result: ProbeClusterResult,
}

// prober.go:403-405
pub const PROBE_CLUSTER_INFO_INVALID: ProbeClusterInfo = ProbeClusterInfo {
    id: PROBE_CLUSTER_ID_INVALID,
    created_at: None,
    goal: ProbeClusterGoal {
        available_bandwidth_bps: 0,
        expected_usage_bps: 0,
        desired_bps: 0,
        duration: 0,
        desired_bytes: 0,
    },
    result: ProbeClusterResult {
        start_time: None,
        end_time: None,
        packets_probe: 0,
        bytes_probe: 0,
        packets_non_probe_primary: 0,
        bytes_non_probe_primary: 0,
        packets_non_probe_rtx: 0,
        bytes_non_probe_rtx: 0,
        is_completed: false,
    },
};

#[cfg(test)]
#[path = "prober_tests.rs"]
mod tests;
