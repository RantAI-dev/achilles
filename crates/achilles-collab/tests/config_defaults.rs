#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The default limits and timings of the document sockets and rooms are the plan's numbers (W4-3 PR
//! B, plan items 9 to 21). Written before the build; do not edit to make a test pass.

mod support;

use std::time::Duration;

use achilles_collab::config::CollabConfig;

const MIB: usize = 1024 * 1024;

#[test]
fn the_socket_frame_and_queue_limits_are_the_plan_defaults() {
    let config = CollabConfig::default();
    assert_eq!(config.max_frame_bytes, MIB);
    assert_eq!(config.outbound_queue_bytes, 4 * MIB);
    assert_eq!(config.inbound_frames, 32);
    assert_eq!(config.idle_timeout, Duration::from_secs(90));
}

#[test]
fn the_auth_and_hello_timeouts_are_ten_seconds() {
    let config = CollabConfig::default();
    assert_eq!(config.auth_timeout, Duration::from_secs(10));
    assert_eq!(config.hello_timeout, Duration::from_secs(10));
}

#[test]
fn the_frame_and_byte_budgets_are_the_plan_rates() {
    let config = CollabConfig::default();
    assert_eq!(config.frame_rate_per_sec, 60);
    assert_eq!(config.frame_rate_burst, 120);
    assert_eq!(config.byte_rate_per_sec, 2 * MIB as u64);
    assert_eq!(config.byte_rate_burst, 4 * MIB as u64);
}

#[test]
fn awareness_is_throttled_to_one_hundred_milliseconds_and_capped_at_4096_bytes() {
    let config = CollabConfig::default();
    assert_eq!(config.awareness_interval, Duration::from_millis(100));
    assert_eq!(config.awareness_max_bytes, 4096);
}

#[test]
fn the_room_caps_are_a_thousand_rooms_and_one_gib_with_an_eightfold_memory_multiple() {
    let config = CollabConfig::default();
    assert_eq!(config.max_rooms, 1000);
    assert_eq!(config.max_rooms_per_org, 500);
    assert_eq!(config.byte_cap, 1024 * MIB as u64);
    assert_eq!(config.memory_multiple, 8);
}

#[test]
fn one_org_may_hold_half_the_byte_cap() {
    assert_eq!(CollabConfig::default().org_share_percent, 50);
}

#[test]
fn a_room_closes_after_a_five_second_grace_with_no_member() {
    assert_eq!(CollabConfig::default().join_grace, Duration::from_secs(5));
}

#[test]
fn members_are_revalidated_every_sixty_seconds() {
    assert_eq!(
        CollabConfig::default().revalidate_interval,
        Duration::from_secs(60)
    );
}

#[test]
fn three_strikes_in_five_minutes_ban_a_join_for_five_minutes() {
    let config = CollabConfig::default();
    assert_eq!(config.strike_limit, 3);
    assert_eq!(config.strike_window, Duration::from_secs(5 * 60));
    assert_eq!(config.strike_ban, Duration::from_secs(5 * 60));
}

#[test]
fn store_calls_time_out_after_ten_seconds_and_checkpoints_run_two_at_a_time() {
    let config = CollabConfig::default();
    assert_eq!(config.store_timeout, Duration::from_secs(10));
    assert_eq!(config.checkpoint_concurrency, 2);
    assert_eq!(config.shutdown_checkpoint_wait, Duration::from_secs(10));
}

#[test]
fn room_loads_run_four_at_a_time() {
    assert_eq!(CollabConfig::default().room_load_concurrency, 4);
}
