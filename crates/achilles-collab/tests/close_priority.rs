#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Closes that matter come at once (W4-3, second review): a room close drops what is queued
//! ahead of it, and a bystander pushed out by somebody else's leave gets 1013, not that
//! somebody's code.

mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use serde_json::json;
use support::{Client, GENERATION, Harness, Peer};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// Small outbound queues and one strike to a ban, so a bystander's wrongly-recorded strike
/// would refuse his rejoin.
fn tight() -> CollabConfig {
    CollabConfig {
        outbound_queue_bytes: 300,
        strike_limit: 1,
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    }
}

#[tokio::test(start_paused = true)]
async fn a_bystander_pushed_out_by_a_leave_gets_1013_and_no_strike() {
    let h = Harness::with_config(tight());
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;

    // Bob never reads: one broadcast fills most of his 300-byte queue behind the stuck send.
    bob_client.stall();
    ada_client.awareness(&json!({ "cursor": 1 }));
    tokio::time::advance(Duration::from_millis(150)).await;
    h.settle().await;
    ada_client.update(GENERATION, Peer::new(1).paragraph(&"x".repeat(200)));
    assert_eq!(ada_client.expect_ack().await, 1);

    // Ada's garbage update closes her 4400; her leave announcement overflows Bob's queue.
    ada_client.update(GENERATION, vec![9, 9, 9]);
    ada_client.expect_close(4400).await;
    h.settle().await;

    bob_client.resume();
    bob_client.expect_close(1013).await;

    // One strike would ban Bob (limit 1): he rejoins, so he got none.
    let _rejoined = joined(&h, &bob).await;
}
