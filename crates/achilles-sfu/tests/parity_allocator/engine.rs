//! What stands behind the allocator: the real forwarders and the real probe observer. The rest is
//! set up by the steps of the case or played back from its calls.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;

use achilles_sfu::ccutils::prober::{ProbeClusterId, ProbeClusterInfo};
use achilles_sfu::forwarder::{
    Forwarder, ForwarderConfig, Kind, Mime, VideoAllocation, VideoLayerMode,
};
use achilles_sfu::pacer::probe_observer::ProbeObserver;
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::streamallocator::{EngineAccess, LayerSnapshot, ProbeWrite, TrackKey};
use serde_json::{Value, json};

use crate::common::cluster::cluster_value;
use crate::common::forwarder::allocation_value;
use crate::common::go_float;
use crate::common::values::{int, list};
use crate::names::Names;

/// The size of a probe packet before the first `set_probe_write`. The README does not name it. A
/// wrong one shows in `packets_probe` of every cluster.
const PROBE_PACKET: i64 = 1_100;

pub struct FakeTrack {
    key: TrackKey,
    pub forwarder: Forwarder,
    pub layers: LayerSnapshot,
    /// Packets, repeated NACKs.
    pub nack_stats: (u32, u32),
    pub cluster: ProbeClusterId,
    pub probe_packet: i64,
}

pub struct Engine {
    names: Rc<Names>,
    pub now: MonoNanos,
    tracks: Vec<FakeTrack>,
    pub observer: ProbeObserver,
    pub last_sent_at: Option<MonoNanos>,
    pub rtt: Option<f64>,
    /// Every call of the allocator that the case files have, as they write it.
    calls: Rc<RefCell<Vec<Value>>>,
    /// The calls Go made in this step whose answers are played back.
    writes: VecDeque<Value>,
    silences: VecDeque<Value>,
}

impl Engine {
    pub fn new(names: Rc<Names>, calls: Rc<RefCell<Vec<Value>>>, now: MonoNanos) -> Self {
        Self {
            names,
            now,
            tracks: Vec::new(),
            observer: ProbeObserver::new(),
            last_sent_at: None,
            rtt: None,
            calls,
            writes: VecDeque::new(),
            silences: VecDeque::new(),
        }
    }

    // downtrack.go:440, the flags of the forwarder, and forwarder.go:427-433 for the codec
    pub fn add_track(&mut self, key: TrackKey) {
        assert!(!self.has(key), "the track is there already");
        let mut forwarder = Forwarder::new(Kind::Video, ForwarderConfig::default());
        forwarder.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::Unused);
        self.tracks.push(FakeTrack {
            key,
            forwarder,
            layers: LayerSnapshot::default(),
            nack_stats: (0, 0),
            cluster: ProbeClusterId(0),
            probe_packet: PROBE_PACKET,
        });
    }

    fn has(&self, key: TrackKey) -> bool {
        self.tracks.iter().any(|track| track.key == key)
    }

    pub fn track(&self, key: TrackKey) -> &FakeTrack {
        let track = self.tracks.iter().find(|track| track.key == key);
        track.unwrap_or_else(|| panic!("no track {key:?}"))
    }

    pub fn track_mut(&mut self, key: TrackKey) -> &mut FakeTrack {
        let track = self.tracks.iter_mut().find(|track| track.key == key);
        track.unwrap_or_else(|| panic!("no track {key:?}"))
    }

    /// Takes the answers from the events Go handled in this step.
    pub fn play_back(&mut self, events: &Value) {
        self.writes.clear();
        self.silences.clear();
        for event in list(events) {
            for call in list(&event["calls"]) {
                match call[0].as_str() {
                    Some("write_probe_packets") => self.writes.push_back(call.clone()),
                    Some("time_since_last_sent_packet") => self.silences.push_back(call.clone()),
                    _ => {}
                }
            }
        }
    }

    /// Packets through the pacer, which shows each one to the observer. The answer is the cluster
    /// they complete.
    pub fn send(
        &mut self,
        key: TrackKey,
        packets: i64,
        size: i64,
        is_rtx: bool,
        is_probe: bool,
    ) -> Option<ProbeClusterId> {
        let cluster = self.track(key).cluster;
        let mut completed = None;
        for _ in 0..packets {
            self.last_sent_at = Some(self.now);
            let answer = self
                .observer
                .record_packet(size, is_rtx, cluster, is_probe, self.now);
            assert!(completed.is_none() || answer.is_none(), "completed twice");
            completed = completed.or(answer);
        }
        completed
    }

    fn log(&self, call: Value) {
        self.calls.borrow_mut().push(call);
    }
}

impl EngineAccess for Engine {
    // the reads of the forwarder and of the layers are not in the case files
    fn forwarder(&mut self, key: TrackKey) -> Option<&mut Forwarder> {
        Some(&mut self.track_mut(key).forwarder)
    }

    fn layers(&mut self, key: TrackKey) -> LayerSnapshot {
        self.track(key).layers.clone()
    }

    fn nack_stats(&mut self, key: TrackKey) -> (u32, u32) {
        let (packets, repeated_nacks) = self.track(key).nack_stats;
        let track = self.names.track(key.id);
        self.log(json!(["nack_stats", track, packets, repeated_nacks]));
        (packets, repeated_nacks)
    }

    fn write_probe_packets(&mut self, key: TrackKey, bytes_to_send: i64) -> ProbeWrite {
        // a write Go does not make sends nothing and fails when the calls are compared
        let bytes = self.writes.pop_front().map_or(0, |write| int(&write[3]));
        let size = self.track(key).probe_packet;
        assert_eq!(bytes % size, 0, "{bytes} bytes in packets of {size}");
        let completed = self.send(key, bytes / size, size, false, true);
        self.log(json!([
            "write_probe_packets",
            self.names.track(key.id),
            bytes_to_send,
            bytes,
            completed.map(|cluster| cluster.0),
        ]));
        ProbeWrite { bytes, completed }
    }

    fn set_probe_cluster_id(&mut self, key: TrackKey, cluster: ProbeClusterId) {
        let track = self.names.track(key.id);
        self.log(json!(["set_probe_cluster_id", track, cluster.0]));
        self.track_mut(key).cluster = cluster;
    }

    // downtrack.go:779-781
    fn swap_probe_cluster_id(&mut self, key: TrackKey, from: ProbeClusterId, to: ProbeClusterId) {
        let name = self.names.track(key.id);
        self.log(json!(["swap_probe_cluster_id", name, from.0, to.0]));
        let track = self.track_mut(key);
        if track.cluster == from {
            track.cluster = to;
        }
    }

    fn on_allocation(&mut self, key: TrackKey, allocation: &VideoAllocation, wake_key_frame: bool) {
        self.log(json!([
            "on_allocation",
            self.names.track(key.id),
            allocation_value(*allocation),
            wake_key_frame,
        ]));
    }

    fn start_probe_cluster(&mut self, pci: ProbeClusterInfo, now: MonoNanos) {
        assert_eq!(now, self.now, "the time the allocator hands over");
        self.log(json!(["start_probe_cluster", cluster_value(pci)]));
        self.observer.start_probe_cluster(pci, now);
    }

    fn end_probe_cluster(&mut self, cluster: ProbeClusterId, now: MonoNanos) -> ProbeClusterInfo {
        assert_eq!(now, self.now, "the time the allocator hands over");
        let info = self.observer.end_probe_cluster(cluster, now);
        self.log(json!(["end_probe_cluster", cluster.0, cluster_value(info)]));
        info
    }

    // pacer/base.go:54-56
    fn time_since_last_sent_packet(&mut self, now: MonoNanos) -> i64 {
        assert_eq!(now, self.now, "the time the allocator hands over");
        let recorded = self.silences.pop_front();
        // before the first packet Go answers with its clock less 0, which no step sets up
        let silence = self.last_sent_at.map_or_else(
            || recorded.map_or(i64::MAX, |call| int(&call[1])),
            |at| now - at,
        );
        self.log(json!(["time_since_last_sent_packet", silence]));
        silence
    }

    fn rtt(&mut self) -> Option<f64> {
        self.log(json!(["rtt", self.rtt.map(go_float)]));
        self.rtt
    }
}
