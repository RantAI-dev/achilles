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
// Rust port of pkg/sfu/ccutils/prober.go:305-309 and :417-579 at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences: nothing is logged, the time is an argument, the listener's calls are returned, no lock. The rest of the file is in prober.rs.

//! One probe cluster: how many probe bytes it should have sent by when.

use super::go_convert::{duration_seconds, go_int64};
use super::prober::{
    ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo, ProbeClusterMode, ProbeClusterResult,
};
use crate::packet::MonoNanos;

// prober.go:305-309
/// padding only packets are 255 bytes max + 20 byte header = 4 packets per probe,
/// when not using padding only packets, this is a min and actual sent could be higher
pub(crate) const BYTES_PER_PROBE: i64 = 1100;
/// Nanoseconds, as the next one.
const SLEEP_DURATION: i64 = 20_000_000;
pub(crate) const SLEEP_DURATION_MIN: i64 = 10_000_000;

// prober.go:417-420
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Bucket {
    pub expected_elapsed_duration: i64,
    pub expected_probe_bytes_sent: i64,
}

// prober.go:430-445
#[derive(Debug, Clone)]
pub(crate) struct Cluster {
    info: ProbeClusterInfo,
    mode: ProbeClusterMode,

    base_sleep_duration: i64,
    /// Never empty.
    buckets: Vec<Bucket>,
    bucket_idx: usize,

    probe_bytes_sent: i64,

    start_time: Option<MonoNanos>,
    is_complete: bool,
}

/// Every field of the Go struct but the lock and the listener, for the tests. Of the buckets only
/// their number, the one at `bucket_idx` and the last one.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClusterState {
    pub info: ProbeClusterInfo,
    pub mode: ProbeClusterMode,
    pub base_sleep_duration: i64,
    pub num_buckets: usize,
    pub bucket_idx: usize,
    pub bucket: Bucket,
    pub last_bucket: Bucket,
    pub probe_bytes_sent: i64,
    pub start_time: Option<MonoNanos>,
    pub is_complete: bool,
}

impl Cluster {
    // prober.go:447-459
    /// `None` when there is no memory for the buckets, one for every 20 ms of the duration. The
    /// Go process ends there.
    pub(crate) fn new(
        id: ProbeClusterId,
        mode: ProbeClusterMode,
        pcg: ProbeClusterGoal,
        now: MonoNanos,
    ) -> Option<Self> {
        let mut c = Self {
            info: ProbeClusterInfo {
                id,
                created_at: Some(now),
                goal: pcg,
                result: ProbeClusterResult::default(),
            },
            mode,
            base_sleep_duration: 0,
            buckets: Vec::new(),
            bucket_idx: 0,
            probe_bytes_sent: 0,
            start_time: None,
            is_complete: false,
        };
        c.init_probes()?;
        Some(c)
    }

    // prober.go:461-512
    fn init_probes(&mut self) -> Option<()> {
        let goal = &mut self.info.goal;
        let duration = duration_seconds(goal.duration);

        goal.desired_bytes = go_int64((goal.desired_bps as f64 * duration / 8.0 + 0.5).round());

        let mut num_buckets = go_int64((duration / duration_seconds(SLEEP_DURATION) + 0.5).round());
        if num_buckets < 1 {
            num_buckets = 1;
        }
        let mut num_intervals = num_buckets;

        // for linear chirp, group intervals with decreasing duration, i.e. incraasing bitrate,
        // by aiming to send same number of bytes in each interval, as intervals get shorter, the bitrate is higher
        if self.mode == ProbeClusterMode::LinearChirp {
            let mut sum: i64 = 0;
            let mut i: i64 = 1;
            loop {
                sum = sum.wrapping_add(i);
                if sum >= num_buckets {
                    break;
                }
                i = i.wrapping_add(1);
            }
            num_buckets = i;
            num_intervals = sum;
        }

        // The divisor is 1 or more on both ways above, so there is always a result
        self.base_sleep_duration = goal.duration.checked_div(num_intervals).unwrap_or(0);
        if self.base_sleep_duration < SLEEP_DURATION_MIN {
            self.base_sleep_duration = SLEEP_DURATION_MIN;
        }

        // 0 only for a negative duration above -10 ms. The division below then gives an infinity or
        // not a number, and go_int64 the number Go has
        num_intervals =
            go_int64((duration / duration_seconds(self.base_sleep_duration) + 0.5).round());
        let probe_bps = goal.desired_bps.wrapping_sub(goal.expected_usage_bps);
        let desired_probe_bytes_per_interval = go_int64(
            (((duration * probe_bps as f64 / 8.0) + num_intervals as f64 - 1.0)
                / num_intervals as f64
                + 0.5)
                .round(),
        );

        self.buckets
            .try_reserve_exact(usize::try_from(num_buckets).ok()?)
            .ok()?;
        for i in 0..num_buckets {
            let mut expected_elapsed_duration = match self.mode {
                ProbeClusterMode::Uniform => self.base_sleep_duration,
                ProbeClusterMode::LinearChirp => num_buckets
                    .wrapping_sub(i)
                    .wrapping_mul(self.base_sleep_duration),
            };
            if let Some(previous) = self.buckets.last() {
                expected_elapsed_duration =
                    expected_elapsed_duration.wrapping_add(previous.expected_elapsed_duration);
            }
            self.buckets.push(Bucket {
                expected_elapsed_duration,
                expected_probe_bytes_sent: i
                    .wrapping_add(1)
                    .wrapping_mul(desired_probe_bytes_per_interval),
            });
        }
        Some(())
    }

    // `Start` (prober.go:514-518) only calls the listener, `Prober::get_front_cluster` does that.

    // prober.go:520-522
    pub(crate) fn id(&self) -> ProbeClusterId {
        self.info.id
    }

    // prober.go:524-529
    pub(crate) fn info(&self) -> ProbeClusterInfo {
        self.info
    }

    // prober.go:531-536
    pub(crate) fn probes_sent(&mut self, bytes_sent: i64) {
        self.probe_bytes_sent = self.probe_bytes_sent.wrapping_add(bytes_sent);
    }

    // prober.go:538-544
    pub(crate) fn mark_completed(&mut self, result: ProbeClusterResult) {
        self.is_complete = true;
        self.info.result = result;
    }

    // prober.go:546-579
    /// How long to sleep, 0 when the cluster is complete, and the bytes Go passes to `OnSendProbe`,
    /// 0 when it does not call it.
    pub(crate) fn process(&mut self, now: MonoNanos) -> (i64, i64) {
        if self.is_complete {
            return (0, 0);
        }

        let mut bytes_to_send = 0;
        if let Some(start_time) = self.start_time {
            // As Go's Time.Sub, which stops at the limits
            let since_start = now.saturating_sub(start_time);
            if since_start > self.bucket().expected_elapsed_duration {
                self.bucket_idx = self.bucket_idx.wrapping_add(1);
                let mut overflow = false;
                if self.bucket_idx >= self.buckets.len() {
                    // when overflowing, repeat the last bucket
                    self.bucket_idx = self.buckets.len().saturating_sub(1);
                    overflow = true;
                }
                let expected = self.bucket().expected_probe_bytes_sent;
                if expected > self.probe_bytes_sent || overflow {
                    bytes_to_send =
                        BYTES_PER_PROBE.max(expected.wrapping_sub(self.probe_bytes_sent));
                }
            }
        } else {
            self.start_time = Some(now);
            bytes_to_send = BYTES_PER_PROBE;
        }

        (SLEEP_DURATION_MIN, bytes_to_send)
    }

    /// The one at `bucket_idx`, which is always inside: there is a bucket, and `process` keeps the
    /// index below their number.
    fn bucket(&self) -> Bucket {
        self.buckets
            .get(self.bucket_idx)
            .copied()
            .unwrap_or_default()
    }

    pub(crate) fn debug_state(&self) -> ClusterState {
        ClusterState {
            info: self.info,
            mode: self.mode,
            base_sleep_duration: self.base_sleep_duration,
            num_buckets: self.buckets.len(),
            bucket_idx: self.bucket_idx,
            bucket: self.bucket(),
            last_bucket: self.buckets.last().copied().unwrap_or_default(),
            probe_bytes_sent: self.probe_bytes_sent,
            start_time: self.start_time,
            is_complete: self.is_complete,
        }
    }
}
