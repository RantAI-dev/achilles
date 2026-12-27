//! LiveKit has no tests for these parts of the manager. Each value follows from reading the Go code.
#![allow(
    clippy::unwrap_used,
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "tests"
)]

use std::collections::BTreeMap;

use super::{
    Counters, Invalid, ManagerCall, ManagerEvent, StreamTrackerConfig, StreamTrackerManager,
    StreamTrackerManagerConfig, TrackCodec, TrackInfo, TrackSource, TrackType, VideoLayerMode,
};
use crate::bitrates::Bitrates;
use crate::packet::MonoNanos;
use crate::streamtracker::{StreamStatus, StreamTrackerPacketConfig};

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;
const VP8: &str = "video/VP8";

fn camera(layers: &[i32]) -> TrackInfo {
    TrackInfo {
        track_type: TrackType::Video,
        source: TrackSource::Camera,
        muted: false,
        codecs: Vec::new(),
        layers: layers.to_vec(),
    }
}

/// Trackers that no status tick stops within a test, with a report every second.
fn patient() -> StreamTrackerManagerConfig {
    let tracker = StreamTrackerPacketConfig {
        samples_required: 1,
        cycles_required: 1,
        cycle_duration: 100 * SECOND,
    };
    let config = StreamTrackerConfig {
        bitrate_report_interval: BTreeMap::from([(0, SECOND), (1, SECOND), (2, SECOND)]),
        packet_tracker: BTreeMap::from([(0, tracker), (1, tracker), (2, tracker)]),
    };
    StreamTrackerManagerConfig {
        video: config.clone(),
        screenshare: config,
    }
}

fn manager_of(track_info: TrackInfo) -> StreamTrackerManager {
    StreamTrackerManager::new(track_info, VP8, 90_000, &patient())
}

fn manager() -> StreamTrackerManager {
    manager_of(camera(&[0, 1, 2]))
}

fn packet(m: &mut StreamTrackerManager, now: MonoNanos, layer: i32, temporal: i32, size: usize) {
    m.observe(now, layer, temporal, size, 1, false, 0);
}

/// A tracker for each of the layers, each with one packet at `now`.
fn start_layers(m: &mut StreamTrackerManager, now: MonoNanos, layers: &[i32]) {
    for &layer in layers {
        assert!(m.add_tracker(layer, now));
        packet(m, now, layer, 0, 1_000);
    }
}

fn calls(events: Vec<ManagerEvent>) -> Vec<ManagerCall> {
    events.into_iter().map(|event| event.call).collect()
}

use ManagerCall::{
    AvailableLayersChanged as Available, BitrateAvailabilityChanged as Availability,
    MaxAvailableLayerChanged as MaxAvailable, MaxPublishedLayerChanged as MaxPublished,
    MaxTemporalLayerSeenChanged as MaxTemporal,
};

#[test]
fn the_default_configs_are_those_of_livekit() {
    // streamtrackermanager.go:70-108
    let config = StreamTrackerManagerConfig::default();
    assert_eq!(
        config.video.bitrate_report_interval,
        BTreeMap::from([(0, SECOND), (1, SECOND), (2, SECOND)])
    );
    assert_eq!(
        config.screenshare.bitrate_report_interval,
        BTreeMap::from([(0, 4 * SECOND), (1, 4 * SECOND), (2, 4 * SECOND)])
    );
    assert_eq!(config.video.packet_tracker[&1].samples_required, 5);
    assert_eq!(config.screenshare.packet_tracker[&1].samples_required, 1);
}

#[test]
fn a_shared_screen_takes_its_own_config() {
    let config = StreamTrackerManagerConfig::default();
    for (source, expected) in [
        (TrackSource::Camera, &config.video),
        (TrackSource::Unknown, &config.video),
        (TrackSource::ScreenShare, &config.screenshare),
        (TrackSource::ScreenShareAudio, &config.video),
    ] {
        let mut info = camera(&[0]);
        info.source = source;
        let m = StreamTrackerManager::new(info, VP8, 90_000, &config);
        assert_eq!(&m.debug_state().tracker_config, expected, "{source:?}");
    }
}

#[test]
fn the_expected_layer_is_the_highest_of_the_codec_or_else_of_the_track() {
    let codec = |mime: &str, layers: &[i32]| TrackCodec {
        mime_type: mime.to_owned(),
        video_layer_mode: VideoLayerMode::OneSpatialLayerPerStream,
        layers: layers.to_vec(),
    };
    let expected = |codecs: Vec<TrackCodec>, layers: &[i32]| {
        let mut info = camera(layers);
        info.codecs = codecs;
        manager_of(info).get_max_expected_layer()
    };
    assert_eq!(expected(vec![codec(VP8, &[1, 0])], &[0, 1, 2]), 1);
    assert_eq!(expected(vec![codec("VIDEO/vp8", &[0])], &[0, 1, 2]), 0);
    assert_eq!(expected(vec![codec(VP8, &[])], &[0, 1, 2]), 2);
    assert_eq!(expected(vec![codec("video/VP9", &[0])], &[0, 1]), 1);
    // only the first codec of the mime type counts
    assert_eq!(
        expected(vec![codec(VP8, &[0]), codec(VP8, &[2])], &[0, 1, 2]),
        0
    );
    assert_eq!(expected(Vec::new(), &[]), -1);
    assert_eq!(expected(Vec::new(), &[-5]), -1);
    assert_eq!(expected(Vec::new(), &[7]), 7);
}

#[test]
fn new_track_info_only_lowers_the_expected_layer() {
    let mut m = manager_of(camera(&[0, 1]));
    m.update_track_info(camera(&[0, 1, 2]), 0);
    assert_eq!(m.get_max_expected_layer(), 1);
    m.update_track_info(camera(&[0]), 0);
    assert_eq!(m.get_max_expected_layer(), 0);
    m.update_track_info(camera(&[]), 0);
    assert_eq!(m.get_max_expected_layer(), -1);
}

#[test]
fn a_higher_expected_layer_resets_the_trackers_that_start_again() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0, 1, 2]);
    let _ = m.process(0);

    assert_eq!(m.set_max_expected_spatial_layer(0, 1), Ok(2));
    assert_eq!(m.process(1), []);

    assert_eq!(m.set_max_expected_spatial_layer(2, 2), Ok(0));
    assert_eq!(calls(m.process(2)), [Available, Available, MaxAvailable(0)]);
    assert_eq!(m.get_layered_bitrate().0, [0]);
    assert_eq!(m.get_max_expected_layer(), 2);

    packet(&mut m, 3, 1, 0, 10);
    assert_eq!(calls(m.process(3)), [Available, MaxAvailable(1)]);
}

#[test]
fn an_expected_layer_outside_the_trackers_changes_nothing() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0, 1, 2]);
    let _ = m.process(0);
    let before = m.debug_state();
    assert_eq!(m.set_max_expected_spatial_layer(3, 0), Err(Invalid));
    assert_eq!(m.set_max_expected_spatial_layer(i32::MAX, 0), Err(Invalid));
    assert_eq!(m.debug_state(), before);

    // lower is taken whatever it is, and then there is no way up from below -1
    assert_eq!(m.set_max_expected_spatial_layer(-5, 0), Ok(2));
    assert_eq!(m.set_max_expected_spatial_layer(0, 0), Err(Invalid));
    assert_eq!(m.set_max_expected_spatial_layer(-2, 0), Err(Invalid));
    assert_eq!(m.get_max_expected_layer(), -5);

    let mut m = manager_of(camera(&[5]));
    assert_eq!(m.set_max_expected_spatial_layer(6, 0), Err(Invalid));
    assert_eq!(m.set_max_expected_spatial_layer(4, 0), Ok(5));
}

#[test]
fn a_tracker_is_made_once_per_layer() {
    let mut m = manager();
    assert!(!m.add_tracker(-1, 0));
    assert!(!m.add_tracker(3, 0));
    assert!(m.add_tracker(1, 0));
    assert!(m.add_tracker(0, 0));
    assert!(m.add_tracker(1, 0));
    assert!(m.add_tracker(2, 0));
    assert_eq!(calls(m.process(0)), [MaxPublished(1), MaxPublished(2)]);
    assert_eq!(m.get_max_published_layer(), 2);
    assert!(m.get_tracker(1).is_some());
    assert_eq!(m.counters(), Counters::default());
    assert!(m.get_tracker(3).is_none());
    assert_eq!(m.counters().unexpected_layer, 1);
}

#[test]
fn a_layer_without_config_gets_no_tracker() {
    let mut config = patient();
    config.video.bitrate_report_interval.remove(&1);
    config.video.packet_tracker.remove(&2);
    let mut m = StreamTrackerManager::new(camera(&[0, 1, 2]), VP8, 90_000, &config);
    assert!(!m.add_tracker(1, 0));
    assert!(!m.add_tracker(2, 0));
    assert_eq!(m.process(0), []);
    assert_eq!(m.get_max_published_layer(), -1);
}

#[test]
fn the_tracker_of_a_muted_track_starts_paused() {
    let mut info = camera(&[0]);
    info.muted = true;
    let mut m = manager_of(info);
    start_layers(&mut m, 0, &[0]);
    assert_eq!(calls(m.process(0)), [MaxPublished(0)]);
    assert!(m.get_tracker(0).unwrap().debug_state().paused);
}

#[test]
fn muting_takes_the_layers_away_and_unmuting_resets() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0, 1]);
    let _ = m.process(0);

    let mut info = camera(&[0, 1, 2]);
    info.muted = true;
    m.update_track_info(info, 1);
    // layer 0 goes first, while layer 1 is still the highest
    assert_eq!(
        calls(m.process(1)),
        [Available, Available, MaxAvailable(-1)]
    );

    m.update_track_info(camera(&[0, 1, 2]), 2);
    assert_eq!(m.process(2), []);
    packet(&mut m, 3, 1, 0, 10);
    assert_eq!(calls(m.process(3)), [Available, MaxAvailable(1)]);
}

#[test]
fn the_listener_hears_of_layers_and_of_the_highest() {
    let mut m = manager();
    assert!(m.add_tracker(0, 0));
    assert!(m.add_tracker(1, 0));
    let _ = m.process(0);

    packet(&mut m, 1, 1, 0, 10);
    assert_eq!(calls(m.process(1)), [Available, MaxAvailable(1)]);
    // lower than the highest: no new highest
    packet(&mut m, 2, 0, 0, 10);
    assert_eq!(calls(m.process(2)), [Available]);
    assert_eq!(m.get_layered_bitrate().0, [0, 1]);
}

#[test]
fn removing_a_tracker_leaves_its_layer_available() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0, 1]);
    let _ = m.process(SECOND);
    assert_eq!(m.remove_tracker(1, SECOND), Ok(()));
    assert_eq!(m.remove_tracker(1, SECOND), Ok(()));
    assert_eq!(m.remove_tracker(3, SECOND), Err(Invalid));
    assert_eq!(m.remove_tracker(-1, SECOND), Err(Invalid));
    assert_eq!(m.process(SECOND), []);
    let (al, brs) = m.get_layered_bitrate();
    assert_eq!(al, [0, 1]);
    assert_eq!(brs[1], [0; 4]);
    assert_eq!(brs[0], [8_000, 0, 0, 0]);
}

#[test]
fn a_layer_out_of_range_does_not_run_the_ticks_that_are_due() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0]);
    let _ = m.process(0);
    let before = m.debug_state();
    assert!(m.next_wake_up().is_some_and(|at| at < 5 * SECOND));

    assert_eq!(m.remove_tracker(99, 5 * SECOND), Err(Invalid));
    assert_eq!(
        m.set_max_expected_spatial_layer(99, 5 * SECOND),
        Err(Invalid)
    );
    assert_eq!(m.debug_state(), before);
    assert_eq!(m.get_layered_bitrate().0, [0]);
    // no event was queued, and the ticks still come at their time
    assert_eq!(m.process(0), []);
    assert!(!m.process(5 * SECOND).is_empty());
}

#[test]
fn removing_all_trackers_clears_the_layers_without_a_word() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0, 1]);
    let _ = m.process(0);
    assert_eq!(m.set_max_expected_spatial_layer(0, 0), Ok(2));
    m.remove_all_trackers(1);
    assert_eq!(m.process(1), []);
    assert_eq!(m.get_layered_bitrate(), (Vec::new(), Bitrates::default()));
    // taken from the track info again, also upwards
    assert_eq!(m.get_max_expected_layer(), 2);
    assert_eq!(m.next_wake_up(), None);
    assert_eq!(m.get_max_published_layer(), 1);
}

#[test]
fn the_table_holds_cumulative_bitrates_of_the_available_layers() {
    let mut m = manager();
    start_layers(&mut m, 0, &[0, 2]);
    // layer 0 has temporal layers 0 and 2, so the gap at 1 hides 2
    packet(&mut m, 1, 0, 2, 500);
    packet(&mut m, 2, 2, 1, 1_000);
    // no bitrate before the first report
    assert_eq!(m.get_layered_bitrate(), (vec![0, 2], Bitrates::default()));

    let _ = m.process(SECOND);
    let (al, brs) = m.get_layered_bitrate();
    assert_eq!(al, [0, 2]);
    assert_eq!(brs, [[8_000, 0, 0, 0], [0; 4], [8_000, 16_000, 0, 0]]);
}

#[test]
fn layers_in_one_stream_add_up_the_layers_below() {
    let mut info = camera(&[0, 1, 2]);
    info.codecs = vec![TrackCodec {
        mime_type: VP8.to_owned(),
        video_layer_mode: VideoLayerMode::MultipleSpatialLayersPerStream,
        layers: Vec::new(),
    }];
    let mut m = manager_of(info);
    start_layers(&mut m, 0, &[0, 1, 2]);
    packet(&mut m, 1, 1, 1, 1_000);
    let _ = m.process(SECOND);
    // 2/0 = own + 1/0 + 0/0, 1/0 = own + 0/0, temporal 1 of layer 2 is 0 and stays 0
    assert_eq!(
        m.get_layered_bitrate().1,
        [[8_000, 0, 0, 0], [16_000, 16_000, 0, 0], [24_000, 0, 0, 0]]
    );
}

#[test]
fn the_reporter_comes_every_second_after_the_trackers() {
    let mut m = manager();
    m.start(0);
    start_layers(&mut m, 0, &[0]);
    packet(&mut m, 1, 0, 1, 1_000);
    m.start(2);
    let _ = m.process(2);
    assert_eq!(m.next_wake_up(), Some(SECOND));

    let events = m.process(SECOND);
    assert!(events.iter().all(|event| event.at == SECOND));
    let report = |available_layers: Vec<i32>, bitrates| ManagerCall::BitrateReport {
        available_layers,
        bitrates,
    };
    let measured = [[8_000, 16_000, 0, 0], [0; 4], [0; 4]];
    assert_eq!(
        calls(events),
        [Availability, MaxTemporal(1), report(vec![0], measured)]
    );
    assert_eq!(m.get_max_temporal_layer_seen(), 1);

    // nothing arrived: the highest temporal layer seen stays
    assert_eq!(
        calls(m.process(2 * SECOND)),
        [Availability, report(vec![0], Bitrates::default())]
    );
    assert_eq!(m.get_max_temporal_layer_seen(), 1);

    m.close(2 * SECOND);
    assert_eq!(m.next_wake_up(), None);
    m.start(3 * SECOND);
    assert_eq!(m.next_wake_up(), None);
    assert!(!m.add_tracker(0, 3 * SECOND));
    assert_eq!(m.process(9 * SECOND), []);
    assert!(m.debug_state().closed);
}

#[test]
fn a_track_that_is_not_video_has_no_reporter() {
    let mut info = camera(&[]);
    info.track_type = TrackType::Audio;
    let mut m = manager_of(info);
    m.start(0);
    assert_eq!(m.next_wake_up(), None);
}

#[test]
fn one_long_step_gives_what_many_short_ones_give() {
    let config = StreamTrackerManagerConfig::default();
    let new = || {
        let mut m = StreamTrackerManager::new(camera(&[0, 1, 2]), VP8, 90_000, &config);
        m.start(0);
        start_layers(&mut m, 3 * MS, &[0, 1, 2]);
        for i in 1..40 {
            packet(&mut m, i * 100 * MS, 0, i32::from(i % 2 == 0), 1_200);
        }
        m
    };
    let mut at_once = new();
    let mut stepped = new();
    let mut heard = stepped.process(3_900 * MS);
    while let Some(at) = stepped.next_wake_up().filter(|at| *at <= 30 * SECOND) {
        heard.extend(stepped.process(at));
    }
    assert_eq!(at_once.process(30 * SECOND), heard);
    assert_eq!(at_once.debug_state(), stepped.debug_state());
    assert_eq!(
        at_once.get_tracker(0).unwrap().status(),
        StreamStatus::Stopped
    );
    assert!(heard.windows(2).all(|pair| pair[0].at <= pair[1].at));
}

/// Layer 0 measured with temporal layers 0 and 1, three layers expected.
fn measured() -> StreamTrackerManager {
    let mut m = manager();
    m.start(0);
    start_layers(&mut m, 0, &[0]);
    packet(&mut m, 0, 0, 1, 1_000);
    let _ = m.process(SECOND);
    packet(&mut m, SECOND, 0, 0, 1_000);
    packet(&mut m, SECOND, 0, 1, 1_000);
    let _ = m.process(2 * SECOND);
    m
}

#[test]
fn the_distance_counts_temporal_steps_to_what_is_expected() {
    // streamtrackermanager.go:432-484
    let mut m = measured();
    assert_eq!(m.get_max_temporal_layer_seen(), 1);
    // at 0/1, expected 2: two spatial layers of two temporal steps each
    assert_eq!(m.distance_to_desired(), 2.0);

    // declared by its tracker, not yet measured: taken with the highest temporal layer seen
    start_layers(&mut m, 2 * SECOND, &[2]);
    assert_eq!(m.distance_to_desired(), 0.0);

    // more arrives than is expected
    assert_eq!(m.set_max_expected_spatial_layer(0, 2 * SECOND), Ok(2));
    assert_eq!(m.distance_to_desired(), -2.0);

    assert_eq!(m.set_max_expected_spatial_layer(-1, 2 * SECOND), Ok(0));
    assert_eq!(m.distance_to_desired(), 0.0);
}

#[test]
fn nothing_arriving_is_one_step_further_than_the_lowest_layer() {
    let mut m = measured();
    m.remove_all_trackers(2 * SECOND);
    // (2 - 0) * 2 + (1 - 0), and one more
    assert_eq!(m.distance_to_desired(), 3.0);
}

#[test]
fn the_distance_is_0_without_something_to_measure_against() {
    // nothing seen yet
    assert_eq!(manager().distance_to_desired(), 0.0);
    let mut m = measured();
    let mut info = camera(&[0, 1, 2]);
    info.muted = true;
    m.update_track_info(info, 2 * SECOND);
    assert_eq!(m.distance_to_desired(), 0.0);
}
