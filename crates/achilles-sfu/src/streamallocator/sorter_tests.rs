//! The three sorters, one test each with every key. The expected orders follow from `Less` of the
//! Go code (`track.go`). No two tracks tie, so each list has one order only.

use std::cmp::Ordering;

use super::test_support::{key, layer};
use super::track::{AddTrackParams, Track};
use super::{PublisherId, TrackId};
use crate::streamtrackermanager::TrackSource;

fn track(id: u64, priority: u8, spatial: i32, temporal: i32) -> Track {
    let params = AddTrackParams {
        source: TrackSource::Camera,
        priority: 0,
        is_multi_layered: true,
        publisher_id: PublisherId::default(),
        max_layer: layer(spatial, temporal),
    };
    let mut track = Track::new(key(id), &params);
    track.set_priority(priority);
    track
}

fn ids(tracks: &[(Track, f64)]) -> Vec<TrackId> {
    tracks.iter().map(|(track, _)| track.key().id).collect()
}

fn sorted(
    mut tracks: Vec<(Track, f64)>,
    compare: impl Fn(&(Track, f64), &(Track, f64)) -> Ordering,
) -> Vec<TrackId> {
    tracks.sort_by(compare);
    ids(&tracks)
}

#[test]
fn layer_by_layer_goes_by_priority_then_spatial_then_temporal() {
    // the distance is no key of this sorter
    let tracks = vec![
        (track(5, 1, 0, 3), 0.0),
        (track(3, 1, 2, 0), 0.0),
        (track(1, 5, 0, 0), 0.0),
        (track(4, 1, 1, 3), 0.0),
        (track(2, 1, 2, 1), 0.0),
    ];
    // track.go:223-234: the higher priority, then the higher spatial, then the higher temporal layer
    let order = sorted(tracks, |(a, _), (b, _)| a.by_priority_and_max_layer(b));
    assert_eq!(order, [1, 2, 3, 4, 5].map(TrackId));
}

/// The layers go against the distances, as neither distance sorter reads them.
fn by_distance() -> Vec<(Track, f64)> {
    vec![
        (track(3, 1, 2, 3), 0.25),
        (track(1, 5, 0, 0), 0.5),
        (track(4, 1, 2, 2), -0.75),
        (track(2, 1, 0, 0), 2.0),
    ]
}

#[test]
fn a_probe_goes_by_the_higher_priority_then_the_larger_distance() {
    // track.go:253-257
    let order = sorted(by_distance(), |(a, distance_a), (b, distance_b)| {
        a.by_max_distance(*distance_a, b, *distance_b)
    });
    assert_eq!(order, [1, 2, 3, 4].map(TrackId));
}

#[test]
fn an_offer_goes_by_the_lower_priority_then_the_smaller_distance() {
    // track.go:276-280
    let order = sorted(by_distance(), |(a, distance_a), (b, distance_b)| {
        a.by_min_distance(*distance_a, b, *distance_b)
    });
    assert_eq!(order, [4, 3, 2, 1].map(TrackId));
}
