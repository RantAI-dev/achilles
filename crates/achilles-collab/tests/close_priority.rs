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

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use serde_json::json;
use support::{Client, GENERATION, Harness, Next, Peer, WAIT};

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

    // Bob never reads: his socket sticks on Ada's awareness frame, and one broadcast fills
    // most of his 300-byte queue behind it.
    bob_client.stall();
    ada_client.awareness(&json!({ "cursor": 1 }));
    h.settle().await;
    tokio::time::advance(Duration::from_millis(150)).await;
    h.settle().await;
    ada_client.update(GENERATION, Peer::new(1).paragraph(&"x".repeat(200)));
    assert_eq!(ada_client.expect_ack().await, 1);

    // Ada's garbage update closes her 4400; her leave announcement overflows Bob's queue.
    ada_client.update(GENERATION, vec![9, 9, 9]);
    ada_client.expect_close(4400).await;

    bob_client.resume();
    h.settle().await;
    bob_client.expect_close(1013).await;

    // One strike would ban Bob (limit 1): he rejoins, so he got none.
    let _rejoined = joined(&h, &bob).await;
}

/// The kinds of the frames a socket sends until its close, the close last.
async fn kinds_until_close(client: &mut Client) -> Vec<String> {
    let mut kinds = Vec::new();
    loop {
        match client.next_raw(WAIT).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                let frame = decode_server_frame(&bytes).expect("a valid server frame");
                kinds.push(
                    match frame {
                        ServerFrame::Sync { .. } => "Sync",
                        ServerFrame::Update { .. } => "Update",
                        ServerFrame::Ack { .. } => "Ack",
                        ServerFrame::Awareness { .. } => "Awareness",
                        ServerFrame::Error { .. } => "Error",
                    }
                    .to_owned(),
                );
            }
            Next::Message(DocOutbound::Close { code, .. }) => {
                kinds.push(format!("Close({code})"));
                return kinds;
            }
            Next::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
            Next::Silent => panic!("no close within {WAIT:?}; kinds so far {kinds:?}"),
            Next::Gone => panic!("the socket ended without its close; kinds so far {kinds:?}"),
        }
    }
}

/// Gives every ready task its turns without moving the paused clock.
async fn turns() {
    for _ in 0..200 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_revoked_member_with_queued_updates_reads_only_the_error_and_close() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;

    bob_client.stall();
    let peer = Peer::new(1);
    for index in 0..5 {
        ada_client.update(GENERATION, peer.paragraph(&format!("u{index}")));
        assert_eq!(ada_client.expect_ack().await, index + 1);
    }

    h.access.revoke(h.asset, bob.user_id);
    let manager = Arc::clone(&h.manager);
    let asset = h.asset;
    let bob_id = bob.user_id;
    tokio::spawn(async move {
        manager
            .recheck(RecheckScope::AssetUser {
                asset_id: asset,
                user_id: bob_id,
            })
            .await;
    });
    turns().await;

    bob_client.resume();
    assert_eq!(
        kinds_until_close(&mut bob_client).await,
        ["Update", "Error", "Close(4403)"],
        "the update under way finished within its budget; the queued rest were dropped"
    );
}

#[tokio::test(start_paused = true)]
async fn close_asset_drops_a_stalled_members_queued_updates() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;

    bob_client.stall();
    let peer = Peer::new(1);
    for index in 0..3 {
        ada_client.update(GENERATION, peer.paragraph(&format!("u{index}")));
        assert_eq!(ada_client.expect_ack().await, index + 1);
    }

    let manager = Arc::clone(&h.manager);
    let asset = h.asset;
    tokio::spawn(async move { manager.close_asset(asset).await });
    turns().await;

    bob_client.resume();
    assert_eq!(
        kinds_until_close(&mut bob_client).await,
        ["Update", "Error", "Close(4409)"],
        "the update under way finished within its budget; the queued rest were dropped"
    );
    ada_client.expect_close(4409).await;
}
