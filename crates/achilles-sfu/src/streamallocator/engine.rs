//! What the allocator asks of the engine that owns the forwarders and the send path. Ours, not a
//! port of a file: in Go the allocator holds pointers to the down tracks, the pacer and a function
//! for the round trip time.

use crate::bitrates::Bitrates;
use crate::ccutils::prober::{ProbeClusterId, ProbeClusterInfo};
use crate::forwarder::{Forwarder, VideoAllocation};
use crate::packet::MonoNanos;

/// `livekit.TrackID`, as a number the engine gives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct TrackId(pub u64);

/// `livekit.ParticipantID` of the publisher, as a number the engine gives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct PublisherId(pub u64);

/// One subscribed video. `id` is `DownTrack.ID()`. `instance` stands for the pointer to the down
/// track: two down tracks with the same id, one after the other, have two instances.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct TrackKey {
    pub id: TrackId,
    pub instance: u64,
}

/// `DownTrack.getLayeredBitrateWithFEC` (`downtrack_fec.go:173-189`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LayerSnapshot {
    pub available_layers: Vec<i32>,
    /// 0 for a layer whose bitrate is not known, which then counts as not there.
    pub bitrates: Bitrates,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProbeWrite {
    /// Bytes handed to the sender.
    pub bytes: i64,
    /// Set when this write finished the probe cluster. With LiveKit's pass-through pacer the probe
    /// observer sees the packet inside the write.
    pub completed: Option<ProbeClusterId>,
}

/// The allocator calls each method at the place where Go calls the down track, the pacer or the
/// `RTTGetter`.
pub trait EngineAccess {
    /// `None` when there is no such track. The allocator then skips it and counts it.
    fn forwarder(&mut self, key: TrackKey) -> Option<&mut Forwarder>;
    /// `DownTrack.getLayeredBitrateWithFEC`.
    fn layers(&mut self, key: TrackKey) -> LayerSnapshot;
    /// `DownTrack.GetNackStats` (`downtrack.go:2815-2819`). Totals so far: packets sent, repeated
    /// NACKs.
    fn nack_stats(&mut self, key: TrackKey) -> (u32, u32);
    /// `DownTrack.WriteProbePackets(bytes_to_send, false)` (`downtrack.go:2611`).
    fn write_probe_packets(&mut self, key: TrackKey, bytes_to_send: i64) -> ProbeWrite;
    /// `DownTrack.SetProbeClusterId` (`downtrack.go:775-777`).
    fn set_probe_cluster_id(&mut self, key: TrackKey, cluster: ProbeClusterId);
    /// `DownTrack.SwapProbeClusterId` (`downtrack.go:779-781`): `to`, if the track has `from`.
    fn swap_probe_cluster_id(&mut self, key: TrackKey, from: ProbeClusterId, to: ProbeClusterId);
    /// Go's `maybeAddTransition` (`downtrack.go:1755-1767`), and `postKeyFrameRequestEvent` before
    /// it when `wake_key_frame` is true. True after an allocation, false after a pause. Also after a
    /// step up that found nothing, with the allocation that stays.
    fn on_allocation(&mut self, key: TrackKey, allocation: &VideoAllocation, wake_key_frame: bool);
    /// `Pacer.StartProbeCluster`, [`crate::pacer::probe_observer::ProbeObserver`].
    fn start_probe_cluster(&mut self, pci: ProbeClusterInfo, now: MonoNanos);
    /// `Pacer.EndProbeCluster`.
    fn end_probe_cluster(&mut self, cluster: ProbeClusterId, now: MonoNanos) -> ProbeClusterInfo;
    /// `Pacer.TimeSinceLastSentPacket` (`pacer/base.go:54-56`), nanoseconds. Very large before the
    /// first packet. Counts every packet of the connection, sound too.
    fn time_since_last_sent_packet(&mut self, now: MonoNanos) -> i64;
    /// `RTTGetter`, seconds. `None` when it is not known.
    fn rtt(&mut self) -> Option<f64>;
}
