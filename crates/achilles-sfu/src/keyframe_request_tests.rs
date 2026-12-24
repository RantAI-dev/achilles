//! LiveKit has no tests for these lines alone. Each value follows from reading the Go code.
#![allow(clippy::unwrap_used, clippy::arithmetic_side_effects, reason = "tests")]

use super::{
    KeyFrameRequester, KeyFrameWake, LayerLock, PliThrottle, PliThrottleConfig, key_frame_interval,
};
use crate::packet::MonoNanos;

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000 * MS;
/// Far from time 0, as Go's clock is.
const T: MonoNanos = 1_000 * SECOND;

/// A forwarder that answers what the test says.
struct Fake {
    locked: bool,
    layer: i32,
    expires: bool,
    periodic: bool,
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            locked: false,
            layer: 2,
            expires: false,
            periodic: false,
        }
    }
}

impl LayerLock for Fake {
    fn check_sync(&mut self) -> (bool, i32) {
        (self.locked, self.layer)
    }

    fn maybe_expire_acquire_grace(&mut self, _now: MonoNanos) -> bool {
        std::mem::take(&mut self.expires)
    }

    fn needs_periodic_sync_check(&mut self) -> bool {
        self.periodic
    }
}

fn pli(layer: i32) -> Option<KeyFrameWake> {
    Some(KeyFrameWake {
        send_pli: Some(layer),
        available_layers_changed: false,
    })
}

const NOTHING: Option<KeyFrameWake> = Some(KeyFrameWake {
    send_pli: None,
    available_layers_changed: false,
});

#[test]
fn the_interval_is_two_round_trips_between_200_and_1000_ms() {
    // downtrack.go:986
    for (rtt, ms) in [
        (0, 200),
        (99, 200),
        (100, 200),
        (101, 202),
        (250, 500),
        (499, 998),
        (500, 1_000),
        (501, 1_000),
        (10_000, 1_000),
        // twice the round trip time wraps in 32 bits
        (1 << 31, 200),
        ((1 << 31) + 150, 300),
        (u32::MAX, 1_000),
    ] {
        assert_eq!(key_frame_interval(rtt), ms * MS, "rtt {rtt}");
    }
}

#[test]
fn it_sleeps_until_an_event() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake::default();
    assert_eq!(requester.next_wake_up(), None);
    assert_eq!(requester.process(T, 0, true, &mut forwarder), None);
    assert_eq!(requester.debug_state().wakeups, 0);
}

#[test]
fn it_asks_again_until_the_layer_is_locked() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake::default();
    requester.post_event(T);
    assert_eq!(requester.process(T, 150, true, &mut forwarder), pli(2));
    assert_eq!(requester.next_wake_up(), Some(T + 300 * MS));
    assert_eq!(
        requester.process(T + 300 * MS - 1, 150, true, &mut forwarder),
        None
    );
    assert_eq!(
        requester.process(T + 300 * MS, 150, true, &mut forwarder),
        pli(2)
    );

    forwarder.locked = true;
    assert_eq!(
        requester.process(T + 600 * MS, 150, true, &mut forwarder),
        NOTHING
    );
    assert_eq!(requester.next_wake_up(), None);
    assert_eq!(requester.debug_state().wakeups, 3);
}

#[test]
fn a_late_wake_up_counts_the_next_wait_from_when_it_ran() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake::default();
    requester.post_event(T);
    assert_eq!(
        requester.process(T + SECOND, 0, true, &mut forwarder),
        pli(2)
    );
    assert_eq!(requester.next_wake_up(), Some(T + SECOND + 200 * MS));
}

#[test]
fn an_event_wakes_it_before_the_timer() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake::default();
    requester.post_event(T);
    let _ = requester.process(T, 0, true, &mut forwarder);
    requester.post_event(T + MS);
    requester.post_event(T + 2 * MS);
    assert_eq!(requester.next_wake_up(), Some(T + MS));
    assert_eq!(
        requester.process(T + 2 * MS, 0, true, &mut forwarder),
        pli(2)
    );
    assert_eq!(requester.next_wake_up(), Some(T + 202 * MS));
    assert_eq!(requester.debug_state().wakeups, 2);
}

#[test]
fn a_track_that_cannot_send_asks_nothing_but_keeps_waking() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake::default();
    requester.post_event(T);
    assert_eq!(requester.process(T, 0, false, &mut forwarder), NOTHING);
    assert_eq!(requester.next_wake_up(), Some(T + 200 * MS));
}

#[test]
fn with_no_layer_to_ask_for_it_does_not_wake_again() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake {
        layer: -1,
        ..Fake::default()
    };
    requester.post_event(T);
    assert_eq!(requester.process(T, 0, true, &mut forwarder), NOTHING);
    assert_eq!(requester.next_wake_up(), None);
}

#[test]
fn a_lock_that_can_change_on_its_own_is_looked_at_again() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake {
        locked: true,
        periodic: true,
        ..Fake::default()
    };
    requester.post_event(T);
    assert_eq!(requester.process(T, 0, true, &mut forwarder), NOTHING);
    assert_eq!(requester.next_wake_up(), Some(T + 200 * MS));
}

#[test]
fn an_expired_grace_is_told_to_the_allocator() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake {
        expires: true,
        ..Fake::default()
    };
    requester.post_event(T);
    assert_eq!(
        requester.process(T, 0, true, &mut forwarder),
        Some(KeyFrameWake {
            send_pli: Some(2),
            available_layers_changed: true,
        })
    );
}

#[test]
fn a_closed_requester_never_wakes() {
    let mut requester = KeyFrameRequester::new();
    let mut forwarder = Fake::default();
    requester.post_event(T);
    requester.close();
    requester.post_event(T);
    assert_eq!(requester.next_wake_up(), None);
    assert_eq!(requester.process(T, 0, true, &mut forwarder), None);
    assert!(requester.debug_state().closed);
}

#[test]
fn each_quality_has_its_own_interval() {
    // receiver_base.go:756-766
    let config = PliThrottleConfig::default();
    for (layer, ms) in [(-1, 1_000), (0, 500), (1, 1_000), (2, 1_000), (3, 1_000)] {
        assert_eq!(config.duration_for_layer(layer), ms * MS, "layer {layer}");
        let state = PliThrottle::for_layer(&config, layer).debug_state();
        assert_eq!(
            (state.pli_throttle, state.last_pli_at),
            (ms * MS, 0),
            "layer {layer}"
        );
    }
    let unset = PliThrottleConfig {
        low_quality: 0,
        mid_quality: 0,
        high_quality: -1,
    };
    assert_eq!(
        PliThrottle::for_layer(&unset, 1).debug_state().pli_throttle,
        500 * MS
    );
    assert_eq!(
        PliThrottle::for_layer(&unset, 2).debug_state().pli_throttle,
        -1
    );
    assert_eq!(PliThrottle::new().debug_state().pli_throttle, 500 * MS);
    assert_eq!(PliThrottle::new().debug_state().last_pli_at, 0);
}

#[test]
fn one_request_passes_per_interval() {
    let mut throttle = PliThrottle::new();
    assert!(throttle.send_pli(false, T));
    assert!(!throttle.send_pli(false, T));
    assert!(!throttle.send_pli(false, T + 500 * MS - 1));
    assert!(throttle.send_pli(false, T + 500 * MS));
    // a refused request does not move the interval
    assert!(!throttle.send_pli(false, T + 999 * MS));
    assert!(throttle.send_pli(false, T + SECOND));
}

#[test]
fn a_forced_request_passes_and_starts_the_interval_again() {
    let mut throttle = PliThrottle::new();
    assert!(throttle.send_pli(false, T));
    assert!(throttle.send_pli(true, T + MS));
    assert!(!throttle.send_pli(false, T + 500 * MS));
    assert!(throttle.send_pli(false, T + 501 * MS));
}

#[test]
fn a_new_stream_has_no_history() {
    let mut throttle = PliThrottle::new();
    assert!(throttle.send_pli(false, T));
    throttle.restart();
    assert!(throttle.send_pli(false, T + 1));
}

#[test]
fn a_buffer_that_never_asked_counts_from_time_0() {
    let mut throttle = PliThrottle::new();
    assert!(!throttle.send_pli(false, 500 * MS - 1));
    assert!(throttle.send_pli(false, 500 * MS));
}
