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

// Rust port of pkg/sfu/streamallocator/streamallocator.go:643-929 and 1320-1382 at LiveKit v1.14.1
// (8a74bad9). Changed: translated to Rust; differences D-2, D-6, D-7, D-14.

//! What the allocator does for each event, its state, and the probes.

use super::allocate::{
    is_deficient_congestion_state, is_holdable_congestion_state, update_stream_state_change,
};
use super::engine::{EngineAccess, TrackId};
use super::event::Event;
use super::streamallocator::{
    FLAG_ALLOW_OVERSHOOT_IN_PROBE, FLAG_ALLOW_OVERSHOOT_WHILE_OPTIMAL, PING_LONG, PING_SHORT,
    RTT_PULL_INTERVAL, StateChange, StreamAllocator, StreamAllocatorState,
};
use super::streamstateupdate::{StreamState, StreamStateUpdate};
use crate::bwe::{CongestionState, CongestionStateChange};
use crate::ccutils::probe_signal::ProbeSignal;
use crate::ccutils::prober::{
    PROBE_CLUSTER_ID_INVALID, ProbeClusterGoal, ProbeClusterId, ProbeClusterInfo, ProbeClusterMode,
};
use crate::packet::MonoNanos;

impl StreamAllocator {
    // streamallocator.go:643-675, the back half of postEvent
    pub(super) fn handle_event(
        &mut self,
        engine: &mut dyn EngineAccess,
        event: Event,
        now: MonoNanos,
    ) {
        match event {
            Event::AllocateTrack(track_id) => {
                self.handle_signal_allocate_track(engine, track_id, now);
            }
            Event::AllocateAllTracks => self.handle_signal_allocate_all_tracks(engine, now),
            Event::AdjustState => self.adjust_state(engine, now),
            Event::Estimate(estimate) => self.handle_signal_estimate(engine, estimate, now),
            Event::PeriodicPing => self.handle_signal_periodic_ping(engine, now),
            Event::ProbeClusterSwitch(pci) => {
                self.handle_signal_probe_cluster_switch(engine, pci, now);
            }
            Event::SendProbe(bytes_to_send) => {
                self.handle_signal_send_probe(engine, bytes_to_send, now);
            }
            Event::PacerProbeObserverClusterComplete(cluster) => {
                self.handle_signal_pacer_probe_observer_cluster_complete(engine, cluster, now);
            }
            Event::Resume(track_id) => self.handle_signal_resume(track_id),
            // streamallocator.go:842-844
            Event::SetAllowPause(allow_pause) => self.allow_pause = allow_pause,
            Event::SetChannelCapacity(channel_capacity) => {
                self.handle_signal_set_channel_capacity(engine, channel_capacity, now);
            }
            Event::CongestionStateChange(change) => {
                self.handle_signal_congestion_state_change(engine, change, now);
            }
        }
    }

    // streamallocator.go:677-688
    fn handle_signal_allocate_track(
        &mut self,
        engine: &mut dyn EngineAccess,
        track_id: TrackId,
        now: MonoNanos,
    ) {
        let idx = self
            .video_tracks
            .iter()
            .position(|track| track.key().id == track_id);
        let Some((idx, track)) = idx.and_then(|idx| Some((idx, self.video_tracks.get_mut(idx)?)))
        else {
            return;
        };
        track.set_dirty(false);

        self.allocate_track(engine, idx, now);
    }

    // streamallocator.go:690-698
    fn handle_signal_allocate_all_tracks(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        self.is_allocate_all_pending = false;

        if self.state == StreamAllocatorState::Deficient {
            self.allocate_all_tracks(engine, now);
        }
    }

    // streamallocator.go:704-714
    fn handle_signal_estimate(
        &mut self,
        engine: &mut dyn EngineAccess,
        estimate: i64,
        now: MonoNanos,
    ) {
        // always update NACKs
        let (packet_delta, repeated_nack_delta) = self.get_nack_delta(engine);

        let expected_bandwidth_usage = self.get_expected_bandwidth_usage(engine);
        let change = self.bwe.handle_remb(
            estimate,
            expected_bandwidth_usage,
            packet_delta,
            repeated_nack_delta,
            now,
        );
        // OnCongestionStateChange (:496-501)
        if let Some(change) = change {
            self.post_event(Event::CongestionStateChange(change));
        }
    }

    // streamallocator.go:725-782
    fn handle_signal_periodic_ping(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        // if pause is allowed, there may be no packets sent and BWE could be in congested state,
        // reset BWE if that persists for a while
        if self.allow_pause
            && self.state == StreamAllocatorState::Deficient
            && self.bwe.congestion_state() != CongestionState::None
            && engine.time_since_last_sent_packet(now) > self.config.paused_min_wait
        {
            self.maybe_stop_probe(engine, now);
            self.bwe.reset(now);

            // as BWE is reset, there is no finalizing for active cluster, so reset active cluster id
            self.active_probe_cluster_id = PROBE_CLUSTER_ID_INVALID;
        }

        if self.active_probe_cluster_id != PROBE_CLUSTER_ID_INVALID {
            if !self.active_probe_congesting
                && !self.active_probe_goal_reached
                && self.bwe.probe_cluster_is_goal_reached()
            {
                self.active_probe_goal_reached = true;
                self.maybe_stop_probe(engine, now);
            }

            // finalize any probe that may have finished/aborted
            if let Some((probe_signal, channel_capacity)) = self.bwe.probe_cluster_finalize(now) {
                self.active_probe_cluster_id = PROBE_CLUSTER_ID_INVALID;

                if probe_signal != ProbeSignal::Congesting {
                    if channel_capacity > self.committed_channel_capacity {
                        self.committed_channel_capacity = channel_capacity;
                    }

                    self.maybe_boost_deficient_tracks(engine, now);
                }
            }
        }

        // probe if necessary and timing is right
        if self.state == StreamAllocatorState::Deficient {
            self.maybe_probe(engine, now);
        }

        // As Go's Time.Sub, which stops at the limits
        if now.saturating_sub(self.last_rtt_time) > RTT_PULL_INTERVAL {
            self.last_rtt_time = now;

            if let Some(rtt) = engine.rtt() {
                self.bwe.update_rtt(rtt);
            }
        }
    }

    // streamallocator.go:784-797
    fn handle_signal_probe_cluster_switch(
        &mut self,
        engine: &mut dyn EngineAccess,
        pci: ProbeClusterInfo,
        now: MonoNanos,
    ) {
        self.active_probe_cluster_id = pci.id;
        self.active_probe_goal_reached = false;
        self.active_probe_congesting = false;

        self.bwe.probe_cluster_starting(pci, now);

        engine.start_probe_cluster(pci, now);

        for track in &self.video_tracks {
            engine.set_probe_cluster_id(track.key(), pci.id);
        }
    }

    // streamallocator.go:799-816
    fn handle_signal_send_probe(
        &mut self,
        engine: &mut dyn EngineAccess,
        mut bytes_to_send: i64,
        now: MonoNanos,
    ) {
        if bytes_to_send <= 0 {
            return;
        }

        let mut bytes_sent: i64 = 0;
        for idx in 0..self.video_tracks.len() {
            let Some(track) = self.video_tracks.get(idx) else {
                break;
            };
            let write = track.write_probe_packets(engine, bytes_to_send);
            if let Some(cluster) = write.completed {
                self.on_pacer_probe_observer_cluster_complete(cluster);
            }
            bytes_sent = bytes_sent.wrapping_add(write.bytes);
            bytes_to_send = bytes_to_send.wrapping_sub(write.bytes);
            if bytes_to_send <= 0 {
                break;
            }
        }

        let before_wake_up = self.before_prober_wake_up(now);
        self.prober.probes_sent(bytes_sent, before_wake_up);
        self.post_prober_events(before_wake_up);
    }

    // streamallocator.go:818-827
    fn handle_signal_pacer_probe_observer_cluster_complete(
        &mut self,
        engine: &mut dyn EngineAccess,
        cluster: ProbeClusterId,
        now: MonoNanos,
    ) {
        let pci = engine.end_probe_cluster(cluster, now);

        for track in &self.video_tracks {
            engine.swap_probe_cluster_id(track.key(), pci.id, PROBE_CLUSTER_ID_INVALID);
        }

        self.bwe.probe_cluster_done(pci, now);
        let before_wake_up = self.before_prober_wake_up(now);
        self.prober.cluster_done(&pci, before_wake_up);
        self.post_prober_events(before_wake_up);
    }

    /// The time to hand to the prober for a call other than `add_cluster`. It uses the time only to
    /// first do the wake-ups up to it. One that is due at `now` itself comes after the handler that
    /// makes the call (D-14), so the prober hears a time before it.
    pub(super) fn before_prober_wake_up(&self, now: MonoNanos) -> MonoNanos {
        self.prober
            .next_wake_up()
            .map_or(now, |at| now.min(at.saturating_sub(1)))
    }

    // streamallocator.go:829-840
    fn handle_signal_resume(&mut self, track_id: TrackId) {
        let Some(track) = self.video_track_mut(track_id) else {
            return;
        };

        if track.set_stream_state(StreamState::Active) {
            let mut update = StreamStateUpdate::default();
            update.handle_streaming_change(track, StreamState::Active);
            self.maybe_send_update(update);
        }
    }

    // streamallocator.go:846-854
    fn handle_signal_set_channel_capacity(
        &mut self,
        engine: &mut dyn EngineAccess,
        channel_capacity: i64,
        now: MonoNanos,
    ) {
        self.overridden_channel_capacity = channel_capacity;
        if self.overridden_channel_capacity > 0 {
            self.allocate_all_tracks(engine, now);
        }
    }

    // streamallocator.go:856-897
    fn handle_signal_congestion_state_change(
        &mut self,
        engine: &mut dyn EngineAccess,
        change: CongestionStateChange,
        now: MonoNanos,
    ) {
        if change.to != CongestionState::None {
            // end/abort any running probe if channel is not clear
            self.maybe_stop_probe(engine, now);
        }

        // some tracks may have been held at sub-optimal allocation
        // during early warning hold (if there was one)
        if is_holdable_congestion_state(change.from)
            && change.to == CongestionState::None
            && self.state == StreamAllocatorState::Stable
        {
            let mut update = StreamStateUpdate::default();
            for track in &mut self.video_tracks {
                let allocation = self.counters.check(track.allocate_optimal(
                    engine,
                    FLAG_ALLOW_OVERSHOOT_WHILE_OPTIMAL,
                    false,
                    now,
                ));
                if let Some(allocation) = allocation {
                    update_stream_state_change(track, &allocation, &mut update);
                }
            }
            self.maybe_send_update(update);
        }

        if is_deficient_congestion_state(change.to) {
            if self.active_probe_cluster_id == PROBE_CLUSTER_ID_INVALID {
                self.committed_channel_capacity = change.estimated_available_channel_capacity;

                self.allocate_all_tracks(engine, now);
            } else {
                // the channel capacity is not updated in an active probe
                self.active_probe_congesting = true;
            }
        }
    }

    // streamallocator.go:899-918
    fn set_state(
        &mut self,
        engine: &mut dyn EngineAccess,
        state: StreamAllocatorState,
        now: MonoNanos,
    ) {
        if self.state == state {
            return;
        }

        self.output.state_changes.push(StateChange {
            from: self.state,
            to: state,
        });
        self.state = state;

        // restart everything when state is STABLE
        if state == StreamAllocatorState::Stable {
            self.maybe_stop_probe(engine, now);

            self.bwe.reset(now);

            self.active_probe_cluster_id = PROBE_CLUSTER_ID_INVALID;
            self.restart_ping(PING_LONG, now);
        } else {
            self.restart_ping(PING_SHORT, now);
        }
    }

    // streamallocator.go:920-929, and :700-702, handleSignalAdjustState
    pub(super) fn adjust_state(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        for track in &self.video_tracks {
            if self.counters.check(track.is_deficient(engine)) == Some(true) {
                self.set_state(engine, StreamAllocatorState::Deficient, now);
                return;
            }
        }

        self.set_state(engine, StreamAllocatorState::Stable, now);
    }

    // streamallocator.go:1320-1337. The probe mode is always `padding`, see `new`
    fn maybe_probe(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        if self.overridden_channel_capacity > 0 {
            // do not probe if channel capacity is overridden
            return;
        }

        if !self.bwe.can_probe(now) {
            return;
        }

        self.maybe_probe_with_padding(engine, now);
    }

    // streamallocator.go:1356-1382
    fn maybe_probe_with_padding(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        // use deficient track farthest from desired layer to find how much to probe
        for idx in self.get_max_distance_sorted_deficient_video_tracks(engine) {
            let Some(track) = self.video_tracks.get(idx) else {
                continue;
            };
            let Some((transition, available)) = self
                .counters
                .check(track.get_next_higher_transition(engine, FLAG_ALLOW_OVERSHOOT_IN_PROBE))
            else {
                continue;
            };
            if !available || transition.bandwidth_delta < 0 {
                continue;
            }

            // overshoot a bit to account for noise (in measurement/estimate etc)
            let desired_increase_bps = (transition
                .bandwidth_delta
                .wrapping_mul(self.config.probe_overage_pct)
                / 100)
                .max(self.config.probe_min_bps);
            let expected_bandwidth_usage = self.get_expected_bandwidth_usage(engine);
            self.prober.add_cluster(
                ProbeClusterMode::Uniform,
                ProbeClusterGoal {
                    available_bandwidth_bps: self.committed_channel_capacity,
                    expected_usage_bps: expected_bandwidth_usage,
                    desired_bps: expected_bandwidth_usage.wrapping_add(desired_increase_bps),
                    duration: self.bwe.probe_duration(),
                    desired_bytes: 0,
                },
                now,
            );
            // Go's goroutine starts at once. What it raises comes after this handler
            self.post_prober_events(now);
            break;
        }
    }
}
