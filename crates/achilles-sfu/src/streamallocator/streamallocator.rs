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

// Rust port of pkg/sfu/streamallocator/streamallocator.go:40-68, 181-301, 321-470, 503-577 and
// 600-675 at LiveKit v1.14.1 (8a74bad9). Changed: translated to Rust; differences D-2, D-6, D-7,
// D-12, D-14. The handlers of the events are in handlers.rs, what they allocate in allocate.rs.

//! The allocator itself: its settings, the calls of the engine, the queue and the timers.

use std::collections::VecDeque;

use super::engine::{EngineAccess, TrackId, TrackKey};
use super::event::Event;
use super::streamstateupdate::StreamStateUpdate;
use super::track::{AddTrackParams, Track, TrackDebugState, TrackError};
use crate::buffer::VideoLayer;
use crate::bwe::remotebwe::{RemoteBwe, RemoteBweConfig, RemoteBweState};
use crate::ccutils::prober::{
    PROBE_CLUSTER_ID_INVALID, ProbeClusterId, Prober, ProberCall, ProberEvent, ProberState,
};
use crate::packet::MonoNanos;

// streamallocator.go:40-59. cChannelCapacityInfinity and cFlagAllowOvershootInBoost belong to the
// probe mode `media`
pub(super) const PRIORITY_DEFAULT_SCREENSHARE: u8 = 255;
pub(super) const PRIORITY_DEFAULT_VIDEO: u8 = 1;

pub(super) const FLAG_ALLOW_OVERSHOOT_WHILE_OPTIMAL: bool = true;
pub(super) const FLAG_ALLOW_OVERSHOOT_WHILE_DEFICIENT: bool = false;
pub(super) const FLAG_ALLOW_OVERSHOOT_EXEMPT_TRACK_WHILE_DEFICIENT: bool = true;
pub(super) const FLAG_ALLOW_OVERSHOOT_IN_PROBE: bool = true;
pub(super) const FLAG_ALLOW_OVERSHOOT_IN_CATCHUP: bool = false;

/// Nanoseconds, as the next two.
pub(super) const RTT_PULL_INTERVAL: i64 = 30_000_000_000;

/// The interval of the pings in the state [`StreamAllocatorState::Stable`].
pub const PING_LONG: i64 = RTT_PULL_INTERVAL / 2;
/// The interval of the pings in the state [`StreamAllocatorState::Deficient`].
pub const PING_SHORT: i64 = 100_000_000;

// streamallocator.go:63-68
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StreamAllocatorState {
    #[default]
    Stable,
    Deficient,
}

// streamallocator.go:181-188
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProbeMode {
    #[default]
    Padding,
    /// Not ported, [`StreamAllocator::new`] refuses it.
    Media,
}

// streamallocator.go:190-199
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamAllocatorConfig {
    /// Bits per second.
    pub min_channel_capacity: i64,
    pub disable_estimation_unmanaged_tracks: bool,

    pub probe_mode: ProbeMode,
    pub probe_overage_pct: i64,
    pub probe_min_bps: i64,

    /// Nanoseconds.
    pub paused_min_wait: i64,
}

// streamallocator.go:201-212
impl Default for StreamAllocatorConfig {
    fn default() -> Self {
        Self {
            min_channel_capacity: 0,
            disable_estimation_unmanaged_tracks: false,

            probe_mode: ProbeMode::Padding,
            probe_overage_pct: 120,
            probe_min_bps: 200_000,

            paused_min_wait: 5_000_000_000,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    ProbeModeMedia,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ProbeModeMedia => f.write_str("the probe mode media is not supported"),
        }
    }
}

impl std::error::Error for ConfigError {}

/// How often a track was skipped in a pass (D-6). Go logs no warning or error for a state that
/// should not happen in the lines that are ported.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counters {
    /// The engine had no forwarder for the track.
    pub no_forwarder: u64,
    /// The forwarder answered `Invalid`.
    pub invalid: u64,
}

impl Counters {
    /// `None` for a track to skip.
    pub(super) fn check<T>(&mut self, result: Result<T, TrackError>) -> Option<T> {
        match result {
            Ok(value) => return Some(value),
            Err(TrackError::NoForwarder) => self.no_forwarder = self.no_forwarder.wrapping_add(1),
            Err(TrackError::Invalid) => self.invalid = self.invalid.wrapping_add(1),
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateChange {
    pub from: StreamAllocatorState,
    pub to: StreamAllocatorState,
}

/// What one [`StreamAllocator::process`] led to outside of [`EngineAccess`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AllocatorOutput {
    /// Each call Go makes to `onStreamStateChange`, in order. None of them is empty.
    pub stream_state_updates: Vec<StreamStateUpdate>,
    /// Go only logs these.
    pub state_changes: Vec<StateChange>,
}

// streamallocator.go:224-258
#[derive(Debug)]
pub struct StreamAllocator {
    pub(super) config: StreamAllocatorConfig,
    pub(super) bwe: RemoteBwe,

    pub(super) enabled: bool,
    pub(super) allow_pause: bool,

    pub(super) committed_channel_capacity: i64,
    pub(super) overridden_channel_capacity: i64,

    pub(super) prober: Prober,

    /// In the order they were added (D-2). A track added under an id that is there takes the place
    /// of the old one.
    pub(super) video_tracks: Vec<Track>,
    pub(super) is_allocate_all_pending: bool,

    pub(super) state: StreamAllocatorState,

    pub(super) active_probe_cluster_id: ProbeClusterId,
    pub(super) active_probe_goal_reached: bool,
    pub(super) active_probe_congesting: bool,

    events_queue: VecDeque<Event>,

    pub(super) last_rtt_time: MonoNanos,

    ping_generation: u32,
    ping_interval: i64,
    /// `None` before the start, and when it would be past the last time there is.
    next_ping: Option<MonoNanos>,

    is_started: bool,
    is_stopped: bool,

    pub(super) counters: Counters,
    pub(super) output: AllocatorOutput,
}

/// Every field of the Go struct but the mutex, the callback and what the head of the module names
/// as left out, for the tests. `output` is what the next answer of [`StreamAllocator::process`] holds
/// so far.
#[doc(hidden)]
#[derive(Debug, Clone, PartialEq)]
pub struct StreamAllocatorDebugState {
    pub config: StreamAllocatorConfig,
    pub enabled: bool,
    pub allow_pause: bool,
    pub committed_channel_capacity: i64,
    pub overridden_channel_capacity: i64,
    pub video_tracks: Vec<TrackDebugState>,
    pub is_allocate_all_pending: bool,
    pub state: StreamAllocatorState,
    pub active_probe_cluster_id: ProbeClusterId,
    pub active_probe_goal_reached: bool,
    pub active_probe_congesting: bool,
    pub events_queue: Vec<Event>,
    pub last_rtt_time: MonoNanos,
    pub ping_generation: u32,
    pub ping_interval: i64,
    pub next_ping: Option<MonoNanos>,
    pub is_started: bool,
    pub is_stopped: bool,
    pub counters: Counters,
    pub output: AllocatorOutput,
    pub bwe: RemoteBweState,
    pub prober: ProberState,
    pub prober_next_wake_up: Option<MonoNanos>,
}

impl StreamAllocator {
    // streamallocator.go:260-285, NewStreamAllocator. The estimate is the one from REMB with
    // LiveKit's default settings
    /// `now` is also the time of the last look at the round trip time, less the interval of it.
    pub fn new(
        config: StreamAllocatorConfig,
        enabled: bool,
        allow_pause: bool,
        now: MonoNanos,
    ) -> Result<Self, ConfigError> {
        if config.probe_mode == ProbeMode::Media {
            return Err(ConfigError::ProbeModeMedia);
        }

        Ok(Self {
            config,
            bwe: RemoteBwe::new(RemoteBweConfig::default(), now),
            enabled,
            allow_pause,
            committed_channel_capacity: 0,
            overridden_channel_capacity: 0,
            prober: Prober::new(),
            video_tracks: Vec::new(),
            is_allocate_all_pending: false,
            state: StreamAllocatorState::Stable,
            active_probe_cluster_id: PROBE_CLUSTER_ID_INVALID,
            active_probe_goal_reached: false,
            active_probe_congesting: false,
            events_queue: VecDeque::new(),
            last_rtt_time: now.saturating_sub(RTT_PULL_INTERVAL),
            ping_generation: 0,
            ping_interval: PING_LONG,
            next_ping: None,
            is_started: false,
            is_stopped: false,
            counters: Counters::default(),
            output: AllocatorOutput::default(),
        })
    }

    // streamallocator.go:287-290
    /// Starts the pings and the handling of events. Events that came before it wait.
    pub fn start(&mut self, now: MonoNanos) {
        self.is_started = true;
        self.restart_ping(PING_LONG, now);
    }

    // streamallocator.go:292-301
    /// Ends a running probe. What is still in the queue is not handled any more, and later calls add
    /// nothing to it.
    ///
    /// As every call of the engine: first [`Self::process`], when [`Self::next_wake_up`] is not after
    /// `now`.
    pub fn stop(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) {
        if self.is_stopped {
            return;
        }
        self.is_stopped = true;

        self.maybe_stop_probe(engine, now);
    }

    // streamallocator.go:321-344
    /// Only for a video track, Go drops others here. The answer is the probe cluster the packets of
    /// the track belong to from now on, `SetProbeClusterId` of the down track (`:341`). The caller
    /// sets it on the down track at once, before the next [`Self::process`]. Later it could overwrite
    /// a newer id that `process` has set.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn add_track(&mut self, key: TrackKey, params: &AddTrackParams) -> ProbeClusterId {
        let mut track = Track::new(key, params);
        track.set_priority(params.priority);

        if let Some(existing) = self.video_track_mut(key.id) {
            *existing = track;
        } else {
            self.video_tracks.push(track);
        }

        // Go calls it twice, the first time through SetStreamAllocatorListener. The second one finds
        // the track dirty
        self.maybe_post_event_allocate_track(key);

        self.active_probe_cluster_id
    }

    // streamallocator.go:346-358
    /// Removes only this instance. The state is looked at again also when there was nothing to
    /// remove, as in Go.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn remove_track(&mut self, key: TrackKey) {
        self.video_tracks.retain(|track| track.key() != key);

        // STREAM-ALLOCATOR-TODO: use any saved bandwidth to re-distribute
        self.post_event(Event::AdjustState);
    }

    // streamallocator.go:360-373
    /// 0 for the default of the source. As in Go, this and the calls below look only at the id of the
    /// track, not at the instance.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn set_track_priority(&mut self, key: TrackKey, priority: u8) {
        let changed = self
            .video_track_mut(key.id)
            .is_some_and(|track| track.set_priority(priority));
        if changed && !self.is_allocate_all_pending {
            // do a full allocation on a track priority change to keep it simple
            self.is_allocate_all_pending = true;
            self.post_event(Event::AllocateAllTracks);
        }
    }

    // streamallocator.go:375-380
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn set_allow_pause(&mut self, allow_pause: bool) {
        self.post_event(Event::SetAllowPause(allow_pause));
    }

    // streamallocator.go:382-387
    /// Bits per second to use instead of the estimate. 0 or less goes back to the estimate.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn set_channel_capacity(&mut self, channel_capacity: i64) {
        self.post_event(Event::SetChannelCapacity(channel_capacity));
    }

    // streamallocator.go:389-470
    /// Takes the bitrate of a REMB.
    ///
    /// The caller calls this once for each REMB of the connection, whatever SSRCs the REMB names:
    /// never once for each track, and without a filter on its list of SSRCs. With no video track
    /// left the call does nothing.
    ///
    /// Go differs: every down track calls it for the same REMB, and its lock on one SSRC lets one of
    /// those calls through. With that lock Go also drops a REMB with an empty list of SSRCs, and one
    /// locked to an SSRC that is not of the video tracks. The port has no input for these two.
    ///
    /// The caller calls [`Self::process`] after each datagram that led to a call of this, because the
    /// queue grows until then.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_remb(&mut self, bitrate: i64) {
        // if there are no video tracks, ignore any straggler REMB
        if self.video_tracks.is_empty() {
            return;
        }

        self.post_event(Event::Estimate(bitrate));
    }

    // streamallocator.go:503-506
    /// The available layers of the published track changed.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_available_layers_changed(&mut self, key: TrackKey) {
        self.maybe_post_event_allocate_track(key);
    }

    // streamallocator.go:508-511
    /// The bitrate of a layer of the published track became known.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_bitrate_availability_changed(&mut self, key: TrackKey) {
        self.maybe_post_event_allocate_track(key);
    }

    // streamallocator.go:513-516
    /// `Forwarder::set_max_published_layer` answered true.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_max_published_spatial_changed(&mut self, key: TrackKey) {
        self.maybe_post_event_allocate_track(key);
    }

    // streamallocator.go:518-521
    /// `Forwarder::set_max_temporal_layer_seen` answered true.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_max_published_temporal_changed(&mut self, key: TrackKey) {
        self.maybe_post_event_allocate_track(key);
    }

    // streamallocator.go:523-526
    /// The track was muted or unmuted, by the subscriber or by the publisher.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_subscription_changed(&mut self, key: TrackKey) {
        self.maybe_post_event_allocate_track(key);
    }

    // streamallocator.go:528-545
    /// The subscriber wants another highest layer: what `Forwarder::set_max_spatial_layer` or
    /// `set_max_temporal_layer` answered with true.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_subscribed_layer_changed(&mut self, key: TrackKey, layer: VideoLayer) {
        let should_post = self
            .video_track_mut(key.id)
            .is_some_and(|track| track.set_max_layer(layer) && track.set_dirty(true));

        if should_post {
            self.post_event(Event::AllocateTrack(key.id));
        }
    }

    // streamallocator.go:547-553
    /// The forwarder resumed the track.
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_resume(&mut self, key: TrackKey) {
        self.post_event(Event::Resume(key.id));
    }

    // streamallocator.go:555-569, OnProbeClusterSwitch and OnSendProbe
    /// Puts the calls of the prober in the queue: those made so far, and those of a wake-up up to and
    /// including `now`.
    pub(super) fn post_prober_events(&mut self, now: MonoNanos) {
        let events = self.prober.process(now);
        self.post_events_of_prober(events);
    }

    fn post_events_of_prober(&mut self, events: Vec<ProberEvent>) {
        for event in events {
            self.post_event(match event.call {
                ProberCall::ProbeClusterSwitch(pci) => Event::ProbeClusterSwitch(pci),
                ProberCall::SendProbe(bytes_to_send) => Event::SendProbe(bytes_to_send),
            });
        }
    }

    // streamallocator.go:571-577
    /// The probe observer saw the last packet of the cluster leave, in a write that was not one of
    /// [`EngineAccess::write_probe_packets`].
    ///
    /// Call [`Self::process`] first when [`Self::next_wake_up`] is not after the time of this call,
    /// and again after it, to handle what this call put in the queue.
    pub fn on_pacer_probe_observer_cluster_complete(&mut self, cluster: ProbeClusterId) {
        self.post_event(Event::PacerProbeObserverClusterComplete(cluster));
    }

    // streamallocator.go:599-609
    /// Whether a mute of the subscriber can be applied, for `Forwarder::mute`.
    #[must_use]
    pub fn is_subscribe_mutable(&self, id: TrackId) -> bool {
        self.video_tracks
            .iter()
            .find(|track| track.key().id == id)
            .is_none_or(Track::is_subscribe_mutable)
    }

    // streamallocator.go:611-625
    fn maybe_post_event_allocate_track(&mut self, key: TrackKey) {
        let should_post = self
            .video_track_mut(key.id)
            .is_some_and(|track| track.set_dirty(true));

        if should_post {
            self.post_event(Event::AllocateTrack(key.id));
        }
    }

    /// Go's `s.videoTracks[trackID]`.
    pub(super) fn video_track_mut(&mut self, id: TrackId) -> Option<&mut Track> {
        self.video_tracks
            .iter_mut()
            .find(|track| track.key().id == id)
    }

    // streamallocator.go:627-641, ping, and the `go s.ping(s.pingGeneration.Inc(), ..)` of its callers
    /// The pings of the old interval are gone. One that is in the queue already still runs.
    pub(super) fn restart_ping(&mut self, interval: i64, now: MonoNanos) {
        self.ping_generation = self.ping_generation.wrapping_add(1);
        self.ping_interval = interval;
        self.next_ping = now.checked_add(interval);
    }

    /// The ping that is due at `at`. Those after it up to `now` are dropped, as Go's ticker drops the
    /// ticks nobody took, and it keeps its grid.
    fn take_ping(&mut self, at: MonoNanos, now: MonoNanos) {
        let missed = now
            .saturating_sub(at)
            .checked_div(self.ping_interval)
            .unwrap_or(0);
        self.next_ping = missed
            .checked_add(1)
            .and_then(|intervals| intervals.checked_mul(self.ping_interval))
            .and_then(|wait| at.checked_add(wait));
        self.post_event(Event::PeriodicPing);
    }

    /// When the allocator has something to do without a call of the engine, `None` before the start
    /// and after the stop.
    #[must_use]
    pub fn next_wake_up(&self) -> Option<MonoNanos> {
        if !self.is_started || self.is_stopped {
            return None;
        }

        [self.next_ping, self.prober.next_wake_up()]
            .into_iter()
            .flatten()
            .min()
    }

    // streamallocator.go:643-675, the goroutine that Start starts
    /// Does what is due up to and including `now`, the earliest first, and then handles what is in the
    /// queue. Every handler runs to its end, and what it raises goes to the back.
    ///
    /// Call it at [`Self::next_wake_up`] and after the calls of the engine. The time never goes back.
    /// Go's handlers read the clock when they run, so after a late call everything happens at `now`,
    /// and the pings missed are one, as are the rounds of the prober.
    #[must_use = "Go tells its listener about these"]
    pub fn process(&mut self, engine: &mut dyn EngineAccess, now: MonoNanos) -> AllocatorOutput {
        self.process_observed(engine, now, &mut |_, _, _| {})
    }

    /// [`Self::process`], and `handled` hears after each handler: the allocator, the time the handler
    /// ran at and the event.
    #[doc(hidden)]
    #[must_use = "Go tells its listener about these"]
    pub fn process_observed(
        &mut self,
        engine: &mut dyn EngineAccess,
        now: MonoNanos,
        handled: &mut dyn FnMut(&Self, MonoNanos, &Event),
    ) -> AllocatorOutput {
        while let Some(at) = self.next_wake_up().filter(|at| *at <= now) {
            // The ping first when both are due (D-14)
            if self.next_ping == Some(at) {
                self.take_ping(at, now);
            } else {
                let events = self.prober.process_late(now);
                self.post_events_of_prober(events);
            }
            self.drain(engine, now, handled);
        }
        self.drain(engine, now, handled);

        std::mem::take(&mut self.output)
    }

    fn drain(
        &mut self,
        engine: &mut dyn EngineAccess,
        now: MonoNanos,
        handled: &mut dyn FnMut(&Self, MonoNanos, &Event),
    ) {
        if !self.is_started || self.is_stopped {
            return;
        }

        while let Some(event) = self.events_queue.pop_front() {
            self.handle_event(engine, event, now);
            handled(self, now, &event);
        }
    }

    /// The front half of `postEvent` (`:643-645`).
    pub(super) fn post_event(&mut self, event: Event) {
        // opsqueue.go:122-124
        if self.is_stopped {
            return;
        }

        self.events_queue.push_back(event);
    }

    #[must_use]
    pub fn counters(&self) -> Counters {
        self.counters
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> StreamAllocatorDebugState {
        StreamAllocatorDebugState {
            config: self.config,
            enabled: self.enabled,
            allow_pause: self.allow_pause,
            committed_channel_capacity: self.committed_channel_capacity,
            overridden_channel_capacity: self.overridden_channel_capacity,
            video_tracks: self.video_tracks.iter().map(Track::debug_state).collect(),
            is_allocate_all_pending: self.is_allocate_all_pending,
            state: self.state,
            active_probe_cluster_id: self.active_probe_cluster_id,
            active_probe_goal_reached: self.active_probe_goal_reached,
            active_probe_congesting: self.active_probe_congesting,
            events_queue: self.events_queue.iter().copied().collect(),
            last_rtt_time: self.last_rtt_time,
            ping_generation: self.ping_generation,
            ping_interval: self.ping_interval,
            next_ping: self.next_ping,
            is_started: self.is_started,
            is_stopped: self.is_stopped,
            counters: self.counters,
            output: self.output.clone(),
            bwe: self.bwe.debug_state(),
            prober: self.prober.debug_state(),
            prober_next_wake_up: self.prober.next_wake_up(),
        }
    }
}
