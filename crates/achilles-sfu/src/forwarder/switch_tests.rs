//! Translated from `pkg/sfu/forwarder_test.go`, lines 2628 to 2657 and 2915 on: the timestamp of the
//! first packet after a change of the spatial layer or a restart.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::source_switch::SwitchError;
use super::test_packets::{NOW, SECOND, key_frame, ntp, report};
use super::{Forwarder, ForwarderConfig, Kind, Mime, TranslationParams, VideoLayerMode};
use crate::bitrates::Bitrates;
use crate::buffer::VideoLayer;
use crate::packet::PacketInfo;
use crate::send_clock::SendClock;

// forwarder_test.go:2915-2920
const SSRC_LOW: u32 = 0x0a0a_0a0a;
const SSRC_HIGH: u32 = 0x0c0c_0c0c;
const FRAME: u32 = 3000; // 30 fps at 90 kHz
const HIGH_TS: u32 = 0x1000_0000;

/// Go draws both. The timestamp is in the range Go draws from, 2^31 to 2^31 + 2^30.
const START_SN: u16 = 40_000;
const START_TS: u32 = 0x9000_0000;

/// A forwarder with the send clock Go's has inside it as `rtpStats`.
struct Track {
    f: Forwarder,
    clock: SendClock,
}

impl Track {
    // forwarder_test.go:2922-2937, newWrapTestForwarder. Go takes H.264, see `key_frame`.
    fn new(skip_reference_ts: bool) -> Self {
        let mut f = Forwarder::new(
            Kind::Video,
            ForwarderConfig {
                skip_reference_ts,
                ..ForwarderConfig::default()
            },
        );
        f.determine_codec(Mime::Vp8, 90_000, VideoLayerMode::OneSpatialLayerPerStream);
        f.set_max_spatial_layer(2).unwrap();
        f.set_max_temporal_layer(0);
        f.set_max_published_layer(2, NOW);
        Self {
            f,
            clock: SendClock::new(),
        }
    }

    #[track_caller]
    fn translate(&mut self, pkt: &PacketInfo<'_>, layer: i32) -> TranslationParams {
        self.f
            .get_translation_params(pkt, layer, NOW, &self.clock)
            .unwrap()
    }

    /// Allocates for one available layer and returns the spatial layer of the target.
    fn allocate(&mut self, layer: i32) -> i32 {
        self.f
            .allocate_optimal(&[layer], &bitrates(layer), true, false, NOW)
            .unwrap()
            .target_layer
            .spatial
    }

    /// Restarts for a receiver with new streams.
    fn restart(&mut self, mode: VideoLayerMode) {
        self.f.restart();
        self.f.determine_codec(Mime::Vp8, 90_000, mode);
    }
}

// forwarder_test.go:2939-2943, wrapTestBitrates
fn bitrates(layer: i32) -> Bitrates {
    [0, 1, 2].map(|spatial| [if spatial == layer { 1_000_000 } else { 0 }, 0, 0, 0])
}

// forwarder_test.go:2628-2657, TestGetRefLayerRTPTimestampBounds
#[test]
fn get_ref_layer_rtp_timestamp_bounds() {
    let f = super::forwarder_tests::vp8();
    let invalid = Err(SwitchError::InvalidLayer);

    assert_eq!(f.get_ref_layer_rtp_timestamp(1000, 3, 0), invalid);
    assert_eq!(f.get_ref_layer_rtp_timestamp(1000, 0, 3), invalid);
    assert_eq!(f.get_ref_layer_rtp_timestamp(1000, -1, 0), invalid);
    assert_eq!(f.get_ref_layer_rtp_timestamp(1000, 0, -1), invalid);

    // same-layer translation does not need sender reports
    assert_eq!(f.get_ref_layer_rtp_timestamp(1000, 0, 0), Ok(1000));

    // last valid index must be accepted by the bounds check (may still error for missing SR)
    assert_eq!(
        f.get_ref_layer_rtp_timestamp(1000, 2, 0),
        Err(SwitchError::UnavailableLayerRef)
    );
}

// forwarder_test.go:2971-3012, runToHighLayer
/// Starts the forwarder with dummy forwarding, locks it onto layer 0 (whose first timestamp is
/// `low_start`), switches it to layer 2 when layer 0 stops, forwards layer 2 for `elapsed` seconds,
/// and then has the allocator target layer 0 again. Returns layer 0's timestamp with its cycles at
/// that point, for the keyframe that switches back.
fn run_to_high_layer(track: &mut Track, start_ts: u32, low_start: u32, elapsed: u64) -> u64 {
    // dummy start, then lock onto layer 0: layer 0 becomes the reference layer
    track.f.maybe_start(NOW, START_SN, start_ts);
    track.allocate(0);
    let tp = track.translate(&key_frame(SSRC_LOW, 1000, u64::from(low_start)), 0);
    assert!(!tp.should_drop);
    assert_eq!(track.f.reference_layer_spatial, 0);
    assert_eq!(track.f.current_layer().spatial, 0);

    let sr = |rtp_ts: u32| report(ntp(0), rtp_ts.wrapping_add(FRAME));
    track.f.set_ref_sender_report(0, sr(low_start));
    track.f.set_ref_sender_report(2, sr(HIGH_TS));

    // layer 0 stops, layer 2 is available: switch to layer 2
    assert_eq!(track.allocate(2), 2);
    let tp = track.translate(
        &key_frame(SSRC_HIGH, 5000, u64::from(HIGH_TS + 2 * FRAME)),
        2,
    );
    assert!(!tp.should_drop);
    assert_eq!(track.f.current_layer().spatial, 2);

    // forward layer 2 for `elapsed`
    let ticks = elapsed * 90_000;
    let tp = track.translate(&key_frame(SSRC_HIGH, 5001, u64::from(HIGH_TS) + ticks), 2);
    assert!(!tp.should_drop);

    // layer 2 stops, layer 0 is back: the allocator targets layer 0
    assert_eq!(track.allocate(0), 0);

    u64::from(low_start) + ticks + u64::from(FRAME)
}

#[track_caller]
fn assert_switches_back(track: &mut Track, low_ts: u64) {
    let tp = track.translate(&key_frame(SSRC_LOW, 1001, low_ts), 0);
    assert!(!tp.should_drop, "switch point rejected");
    assert_eq!(track.f.current_layer().spatial, 0);
}

// forwarder_test.go:3014-3059, TestForwarderSwitchBackAfterReferenceTimestampWrap
mod forwarder_switch_back_after_reference_timestamp_wrap {
    use super::*;

    // maybeStart draws the dummy first timestamp in [2^31, 2^31 + 2^30), so a reference layer
    // starting above 2^31 + 2^30 always yields a negative dummyStartTSOffset
    const LOW_START: u32 = 0xf000_0000;

    #[test]
    fn after_the_wrap() {
        let mut track = Track::new(false);
        let low_ts = run_to_high_layer(&mut track, START_TS, LOW_START, 3600);

        // preconditions: negative offset, layer 0 wrapped and its 32-bit timestamp is below |offset|
        let offset = track.f.dummy_start_ts_offset.cast_signed();
        assert!(offset < 0);
        assert_eq!(low_ts >> 32, 1);
        assert!((low_ts & 0xffff_ffff).cast_signed() < -offset);

        assert_switches_back(&mut track, low_ts);
    }

    #[test]
    fn before_the_wrap() {
        let mut track = Track::new(false);
        let low_ts = run_to_high_layer(&mut track, START_TS, LOW_START, 1800);
        // Go's comment says the half hour stays below the wrap
        assert_eq!(low_ts >> 32, 0);

        assert_switches_back(&mut track, low_ts);
    }

    #[test]
    fn random_start_and_duration() {
        // splitmix64, so every run takes the same 400 cases
        let mut state = 1_u64;
        let mut random = || {
            state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = state;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        };
        for _ in 0..400 {
            let mut track = Track::new(false);
            let start_ts = (1 << 31) + u32::try_from(random() >> 34).unwrap();
            let low_start = u32::try_from(random() >> 32).unwrap();
            let elapsed = 60 + random() % (26 * 3600);
            let low_ts = run_to_high_layer(&mut track, start_ts, low_start, elapsed);

            assert_switches_back(&mut track, low_ts);
        }
    }
}

// forwarder_test.go:3061-3101, TestForwarderRestartKeepsTimestampContinuity
/// Receiver restart on a downtrack that started with dummy forwarding: the new reference layer's
/// timestamps must keep mapping onto the downtrack's existing timeline on every switch after
/// the restart, not only on the first one.
#[test]
fn forwarder_restart_keeps_timestamp_continuity() {
    let mut track = Track::new(false);

    // dummy start, lock onto layer 0 with a reference timestamp that yields a negative offset
    track.f.maybe_start(NOW, START_SN, START_TS);
    track.allocate(0);
    let tp = track.translate(&key_frame(SSRC_LOW, 1000, 0xf000_0000), 0);
    assert!(!tp.should_drop);
    assert!(track.f.dummy_start_ts_offset.cast_signed() < 0);

    // the downtrack has been sending: rtpStats is initialized on the first forwarded packet
    track
        .clock
        .on_first_packet(NOW, NOW, tp.rtp.ext_timestamp, 90_000);

    // upstream receiver restart: new stream, new timestamp base for every layer
    track.restart(VideoLayerMode::OneSpatialLayerPerStream);
    let new_low_start = 0x2000_0000;
    track
        .f
        .set_ref_sender_report(0, report(ntp(0), new_low_start));
    track.f.set_ref_sender_report(2, report(ntp(0), HIGH_TS));

    track.allocate(0);
    let tp = track.translate(&key_frame(SSRC_LOW, 1, u64::from(new_low_start)), 0);
    assert!(!tp.should_drop);
    let last_ts = tp.rtp.ext_timestamp;

    // one frame later, switch to layer 2: the timestamp must advance by about one frame
    track.allocate(2);
    let tp = track.translate(&key_frame(SSRC_HIGH, 1, u64::from(HIGH_TS + FRAME)), 2);
    assert!(!tp.should_drop);
    // Go allows up to a second, because its clock runs on between the calls. Here it stands still:
    // the restart took one tick (forwarder.go:2140-2144), which the offset does not have
    assert_eq!(tp.rtp.ext_timestamp - last_ts, u64::from(FRAME) - 1);
}

// forwarder_test.go:3103-3142, TestForwarderSkipReferenceTSRestartNoOffset
/// Stream without a usable reference layer (incomplete sender reports, `skipReferenceTS`): `refTS`
/// is the last outgoing timestamp, already on the downtrack's timeline. No dummy start offset may be
/// computed or applied, otherwise the gap between the last packet and the restart is added again
/// on every later switch.
#[test]
fn forwarder_skip_reference_ts_restart_no_offset() {
    let mut track = Track::new(true);

    track.f.maybe_start(NOW, START_SN, START_TS);
    track.allocate(0);
    let tp = track.translate(&key_frame(SSRC_LOW, 1000, 0xf000_0000), 0);
    assert!(!tp.should_drop);
    assert_eq!(track.f.dummy_start_ts_offset, 0);
    let first_ts = tp.rtp.ext_timestamp;

    // the last packet went out 5 s ago
    track
        .clock
        .on_first_packet(NOW - 5 * SECOND, NOW - 5 * SECOND, first_ts, 90_000);

    // upstream restart, new SSRC: the 5 s gap shows up once, at the restart
    track.restart(VideoLayerMode::OneSpatialLayerPerStreamIncompleteRtcpSr);
    track.allocate(0);
    let tp = track.translate(&key_frame(SSRC_HIGH, 1, 0x2000_0000), 0);
    assert!(!tp.should_drop);
    assert_eq!(track.f.dummy_start_ts_offset, 0);
    // Go allows a second more or less, for the time its test takes
    assert_eq!(tp.rtp.ext_timestamp - first_ts, 5 * 90_000);
    let last_ts = tp.rtp.ext_timestamp;

    // one frame later, switch to another layer: the gap must not be added again
    track.allocate(2);
    let tp = track.translate(&key_frame(SSRC_LOW, 1, u64::from(HIGH_TS + FRAME)), 2);
    assert!(!tp.should_drop);
    assert_eq!(tp.rtp.ext_timestamp - last_ts, 1);
}

// forwarder_test.go:3144-3152: a bandwidth downgrade keeps the subscriber on the higher spatial layer
// until a lower-layer keyframe is close enough in time. These tests keep the higher layer flowing,
// with sender reports, and ask whether a lower layer that trails by a fixed amount is ever forwarded.
// Trails are LayerSwitchBehindThresholdSeconds plus or minus 10ms.
const HIGH_BASE: u32 = 1_000_000;
const LOW_BASE: u32 = 100_000;

// forwarder_test.go:3154-3195, startDowngradeTrailForwarder
/// Forwards layer 2, then allocates only layer 0 because that is all the channel can hold. The
/// subscriber is deficient: target is 0, current stays 2.
fn start_downgrade_trail() -> Track {
    let bitrates = [[100_000, 0, 0, 0], [0; 4], [2_000_000, 0, 0, 0]];
    let mut track = Track::new(false);

    let alloc = track
        .f
        .allocate_optimal(&[2], &bitrates, true, false, NOW)
        .unwrap();
    assert_eq!(alloc.target_layer.spatial, 2);

    let tp = track.translate(&key_frame(SSRC_HIGH, 1000, u64::from(HIGH_BASE)), 2);
    assert!(!tp.should_drop);
    assert_eq!(track.f.current_layer().spatial, 2);

    // one more in-order frame so the following drops are not the first packet
    let tp = track.translate(&key_frame(SSRC_HIGH, 1001, u64::from(HIGH_BASE + FRAME)), 2);
    assert!(!tp.should_drop);

    track.f.set_ref_sender_report(2, report(ntp(0), HIGH_BASE));
    track.f.set_ref_sender_report(0, report(ntp(0), LOW_BASE));

    track.f.provisional_allocate_prepare(&[0, 2], &bitrates);
    let lowest = VideoLayer {
        spatial: 0,
        temporal: 0,
    };
    let (fitted, _) = track
        .f
        .provisional_allocate(100_000, lowest, true, false)
        .unwrap();
    assert!(fitted);
    let alloc = track.f.provisional_allocate_commit().unwrap();
    assert!(alloc.is_deficient);
    assert_eq!(alloc.target_layer.spatial, 0);
    assert_eq!(track.f.current_layer().spatial, 2);
    track
}

// forwarder_test.go:3199-3226, offerDowngradeTrail
/// Feeds one higher-layer frame, then a lower-layer keyframe whose sender-report-aligned time is
/// `trail_ticks` earlier than that higher-layer frame. Returns whether each was dropped.
fn offer_downgrade_trail(track: &mut Track, trail_ticks: u32) -> (bool, bool) {
    // frames 0 and 1 were forwarded before the downgrade
    let high_ts = HIGH_BASE + 2 * FRAME;
    let low_ts = LOW_BASE + 2 * FRAME - trail_ticks;

    let before = track.f.rtp_munger.get_ext_last_timestamp();
    let high = track.translate(&key_frame(SSRC_HIGH, 1002, u64::from(high_ts)), 2);
    if high.should_drop {
        // a dropped higher-layer frame does not advance the outgoing timestamp
        assert_eq!(track.f.rtp_munger.get_ext_last_timestamp(), before);
    }

    let low = track.translate(&key_frame(SSRC_LOW, 2000, u64::from(low_ts)), 0);
    if !low.should_drop {
        let advance = low.rtp.ext_timestamp - before;
        assert!(advance < 90_000, "switch jumped by {advance} ticks");
    }
    (high.should_drop, low.should_drop)
}

// forwarder_test.go:3228-3244, TestForwarderDowngradeWhenLowerLayerTrails
#[test]
fn forwarder_downgrade_when_lower_layer_trails() {
    // 40 ms, less than the layer switch threshold, and 60 ms, more than it
    for trail_ticks in [3600, 5400] {
        let mut track = start_downgrade_trail();
        // the higher layer is held back while deficient, and the lower one takes over
        assert_eq!(
            offer_downgrade_trail(&mut track, trail_ticks),
            (true, false),
            "{trail_ticks}"
        );
        assert_eq!(track.f.current_layer().spatial, 0);
    }
}

// forwarder_test.go:3246-3253, TestForwarderDowngradePadsGap
#[test]
fn forwarder_downgrade_pads_gap() {
    let mut track = start_downgrade_trail();
    // 1002 is lost, 1003 arrives after the gap
    let tp = track.translate(
        &key_frame(SSRC_HIGH, 1003, u64::from(HIGH_BASE + 2 * FRAME)),
        2,
    );
    assert!(tp.should_drop);
    assert!(
        tp.pad_dropped_slot,
        "a dropped packet after a gap should pad its slot"
    );
}
