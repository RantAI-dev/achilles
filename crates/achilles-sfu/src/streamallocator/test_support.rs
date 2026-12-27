//! An engine for the tests: real forwarders and a real probe observer, and every call the allocator
//! makes in order.
#![allow(
    clippy::unwrap_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "tests"
)]

use super::{
    AddTrackParams, AllocatorOutput, EngineAccess, Event, LayerSnapshot, ProbeWrite, PublisherId,
    StreamAllocator, StreamAllocatorConfig, StreamAllocatorDebugState, StreamAllocatorState,
    TrackId, TrackKey,
};
use crate::bitrates::Bitrates;
use crate::buffer::VideoLayer;
use crate::ccutils::prober::{ProbeClusterId, ProbeClusterInfo};
use crate::forwarder::{
    Forwarder, ForwarderConfig, Kind, Mime, VideoAllocation, VideoLayerMode, VideoPauseReason,
};
use crate::pacer::probe_observer::ProbeObserver;
use crate::packet::MonoNanos;
use crate::streamtrackermanager::TrackSource;

pub(super) const MS: i64 = 1_000_000;
pub(super) const SECOND: i64 = 1_000 * MS;
pub(super) const K: i64 = 1_000;

/// A camera with three layers. All of it is 1 500 000 bit/s.
pub(super) const CAMERA: Bitrates = [
    [50 * K, 75 * K, 100 * K, 150 * K],
    [200 * K, 300 * K, 400 * K, 500 * K],
    [600 * K, 900 * K, 1_200 * K, 1_500 * K],
];

/// Header and padding of one probe packet of the fake sender.
const PROBE_PACKET: i64 = 275;

pub(super) fn layer(spatial: i32, temporal: i32) -> VideoLayer {
    VideoLayer { spatial, temporal }
}

/// The first instance of a track.
pub(super) fn key(id: u64) -> TrackKey {
    TrackKey {
        id: TrackId(id),
        instance: 1,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Call {
    Forwarder(u64),
    Layers(u64),
    NackStats(u64),
    WriteProbe(u64, i64),
    SetProbe(u64, u32),
    SwapProbe(u64, u32, u32),
    Allocation {
        id: u64,
        target: VideoLayer,
        pause_reason: VideoPauseReason,
        wake_key_frame: bool,
    },
    StartProbe(u32),
    EndProbe(u32),
    SinceLastSent,
    Rtt,
}

/// The call after an allocation that lets the track run.
pub(super) fn allocated(id: u64, spatial: i32, temporal: i32) -> Call {
    Call::Allocation {
        id,
        target: layer(spatial, temporal),
        pause_reason: VideoPauseReason::None,
        wake_key_frame: true,
    }
}

pub(super) struct FakeTrack {
    pub(super) key: TrackKey,
    pub(super) forwarder: Option<Forwarder>,
    pub(super) layers: LayerSnapshot,
    pub(super) nacks: (u32, u32),
    pub(super) cluster: ProbeClusterId,
    pub(super) can_write_probes: bool,
}

pub(super) struct FakeEngine {
    pub(super) now: MonoNanos,
    pub(super) tracks: Vec<FakeTrack>,
    pub(super) observer: ProbeObserver,
    pub(super) since_last_sent: i64,
    pub(super) rtt: Option<f64>,
    pub(super) calls: Vec<Call>,
}

impl FakeEngine {
    pub(super) fn track(&mut self, key: TrackKey) -> &mut FakeTrack {
        self.tracks.iter_mut().find(|t| t.key == key).unwrap()
    }
}

impl EngineAccess for FakeEngine {
    fn forwarder(&mut self, key: TrackKey) -> Option<&mut Forwarder> {
        self.calls.push(Call::Forwarder(key.id.0));
        self.track(key).forwarder.as_mut()
    }

    fn layers(&mut self, key: TrackKey) -> LayerSnapshot {
        self.calls.push(Call::Layers(key.id.0));
        self.track(key).layers.clone()
    }

    fn nack_stats(&mut self, key: TrackKey) -> (u32, u32) {
        self.calls.push(Call::NackStats(key.id.0));
        self.track(key).nacks
    }

    fn write_probe_packets(&mut self, key: TrackKey, bytes_to_send: i64) -> ProbeWrite {
        self.calls.push(Call::WriteProbe(key.id.0, bytes_to_send));
        let mut write = ProbeWrite::default();
        let cluster = self.track(key).cluster;
        while self.track(key).can_write_probes && write.bytes < bytes_to_send {
            write.bytes += PROBE_PACKET;
            let completed =
                self.observer
                    .record_packet(PROBE_PACKET, false, cluster, true, self.now);
            write.completed = write.completed.or(completed);
        }
        write
    }

    fn set_probe_cluster_id(&mut self, key: TrackKey, cluster: ProbeClusterId) {
        self.calls.push(Call::SetProbe(key.id.0, cluster.0));
        self.track(key).cluster = cluster;
    }

    fn swap_probe_cluster_id(&mut self, key: TrackKey, from: ProbeClusterId, to: ProbeClusterId) {
        self.calls.push(Call::SwapProbe(key.id.0, from.0, to.0));
        let track = self.track(key);
        if track.cluster == from {
            track.cluster = to;
        }
    }

    fn on_allocation(&mut self, key: TrackKey, allocation: &VideoAllocation, wake_key_frame: bool) {
        self.calls.push(Call::Allocation {
            id: key.id.0,
            target: allocation.target_layer,
            pause_reason: allocation.pause_reason,
            wake_key_frame,
        });
    }

    fn start_probe_cluster(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        self.calls.push(Call::StartProbe(pci.id.0));
        self.observer.start_probe_cluster(pci, now);
    }

    fn end_probe_cluster(&mut self, cluster: ProbeClusterId, now: MonoNanos) -> ProbeClusterInfo {
        self.calls.push(Call::EndProbe(cluster.0));
        self.observer.end_probe_cluster(cluster, now)
    }

    fn time_since_last_sent_packet(&mut self, _now: MonoNanos) -> i64 {
        self.calls.push(Call::SinceLastSent);
        self.since_last_sent
    }

    fn rtt(&mut self) -> Option<f64> {
        self.calls.push(Call::Rtt);
        self.rtt
    }
}

/// An allocator and its engine, started at time 0.
pub(super) struct Bench {
    pub(super) alloc: StreamAllocator,
    pub(super) engine: FakeEngine,
    pub(super) handled: Vec<(MonoNanos, Event)>,
    pub(super) output: AllocatorOutput,
}

impl Bench {
    pub(super) fn new(allow_pause: bool) -> Self {
        Self::with(StreamAllocatorConfig::default(), true, allow_pause)
    }

    pub(super) fn with(config: StreamAllocatorConfig, enabled: bool, allow_pause: bool) -> Self {
        let mut alloc = StreamAllocator::new(config, enabled, allow_pause, 0).unwrap();
        alloc.start(0);
        Self {
            alloc,
            engine: FakeEngine {
                now: 0,
                tracks: Vec::new(),
                observer: ProbeObserver::new(),
                since_last_sent: 0,
                rtt: None,
                calls: Vec::new(),
            },
            handled: Vec::new(),
            output: AllocatorOutput::default(),
        }
    }

    pub(super) fn cameras(count: u64, allow_pause: bool) -> Self {
        let mut bench = Self::new(allow_pause);
        for id in 1..=count {
            bench.add_camera(id);
        }
        bench.run();
        bench.forget();
        bench
    }

    pub(super) fn add_camera(&mut self, id: u64) {
        self.add(key(id), TrackSource::Camera, false, CAMERA, layer(2, 3));
    }

    /// A track that may have and has every layer up to `max_seen`.
    pub(super) fn add(
        &mut self,
        key: TrackKey,
        source: TrackSource,
        is_multi_layered: bool,
        bitrates: Bitrates,
        max_seen: VideoLayer,
    ) -> ProbeClusterId {
        let mut forwarder = Forwarder::new(
            Kind::Video,
            ForwarderConfig {
                disable_opportunistic_allocation: true,
                ..ForwarderConfig::default()
            },
        );
        forwarder.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::OneSpatialLayerPerStream);
        forwarder.set_max_spatial_layer(max_seen.spatial).unwrap();
        forwarder.set_max_published_layer(max_seen.spatial, self.engine.now);
        forwarder.set_max_temporal_layer_seen(max_seen.temporal);
        let params = AddTrackParams {
            source,
            priority: 0,
            is_multi_layered,
            publisher_id: PublisherId(key.id.0 + 100),
            max_layer: forwarder.max_layer(),
        };
        self.engine.tracks.push(FakeTrack {
            key,
            forwarder: Some(forwarder),
            layers: LayerSnapshot {
                available_layers: (0..=max_seen.spatial).collect(),
                bitrates,
            },
            nacks: (0, 0),
            cluster: ProbeClusterId(0),
            can_write_probes: true,
        });
        let cluster = self.alloc.add_track(key, &params);
        self.engine.track(key).cluster = cluster;
        cluster
    }

    pub(super) fn forwarder(&mut self, id: u64) -> &mut Forwarder {
        self.engine.track(key(id)).forwarder.as_mut().unwrap()
    }

    pub(super) fn targets(&mut self) -> Vec<VideoLayer> {
        self.engine
            .tracks
            .iter()
            .map(|t| t.forwarder.as_ref().unwrap().target_layer())
            .collect()
    }

    /// The packets reached the target of every track.
    pub(super) fn reach_targets(&mut self) {
        for track in &mut self.engine.tracks {
            let forwarder = track.forwarder.as_mut().unwrap();
            forwarder.set_current_layer_for_test(forwarder.target_layer());
        }
    }

    /// `process` at the time of the engine.
    pub(super) fn run(&mut self) {
        let now = self.engine.now;
        let handled = &mut self.handled;
        let output = self
            .alloc
            .process_observed(&mut self.engine, now, &mut |_, at, event| {
                handled.push((at, *event));
            });
        self.output
            .stream_state_updates
            .extend(output.stream_state_updates);
        self.output.state_changes.extend(output.state_changes);
        // a call left there would be heard at the wrong time
        assert!(!self.alloc.prober.has_events());
    }

    /// Goes to `to`, with a stop at every wake-up.
    pub(super) fn advance(&mut self, to: MonoNanos) {
        while let Some(at) = self.alloc.next_wake_up().filter(|at| *at <= to) {
            self.engine.now = at;
            self.run();
        }
        self.engine.now = to;
    }

    /// One REMB at `at`.
    pub(super) fn remb(&mut self, at: MonoNanos, bitrate: i64) {
        self.advance(at);
        self.alloc.on_remb(bitrate);
        self.run();
    }

    /// Half of 100 packets are asked for again, and one tick after the 2 s of the NACK window
    /// (`nack_tracker.go:40-44`) the capacity is `capacity`: the lower one of the estimate and 80 %
    /// of what is sent (`remote_bwe.go:197-226`). Gives the time of the second REMB.
    pub(super) fn congest(&mut self, from: MonoNanos, capacity: i64) -> MonoNanos {
        let first = self.engine.tracks[0].key;
        self.engine.track(first).nacks.0 += 100;
        self.engine.track(first).nacks.1 += 50;
        self.remb(from, capacity);
        self.forget();
        let at = from + 2 * SECOND + 1;
        self.remb(at, capacity);
        assert_eq!(self.state().committed_channel_capacity, capacity);
        at
    }

    /// Forgets what was seen so far.
    pub(super) fn forget(&mut self) {
        self.engine.calls.clear();
        self.handled.clear();
        self.output = AllocatorOutput::default();
    }

    /// The calls that change something outside of the allocator.
    pub(super) fn effects(&self) -> Vec<Call> {
        self.engine
            .calls
            .iter()
            .filter(|call| {
                !matches!(
                    call,
                    Call::Forwarder(_) | Call::Layers(_) | Call::NackStats(_)
                )
            })
            .cloned()
            .collect()
    }

    pub(super) fn events(&self) -> Vec<Event> {
        self.handled.iter().map(|(_, event)| *event).collect()
    }

    pub(super) fn state(&self) -> StreamAllocatorDebugState {
        self.alloc.debug_state()
    }

    pub(super) fn is_deficient(&self) -> bool {
        self.state().state == StreamAllocatorState::Deficient
    }
}
