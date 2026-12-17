#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Shutdown decides under the rooms lock who may still open a room, and always waits for
//! the checkpoints it owes (W4-3, second review).

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{Client, GENERATION, Harness, Peer};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// Gives every ready task its turns without moving the paused clock.
async fn turns() {
    for _ in 0..200 {
        tokio::task::yield_now().await;
    }
}

async fn wait_until(mut check: impl FnMut() -> bool, what: &str) {
    for _ in 0..10_000 {
        if check() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("{what} never happened");
}

#[tokio::test(start_paused = true)]
async fn route_opens_no_room_once_shutdown_has_begun() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("saved"));
    assert_eq!(ada_client.expect_ack().await, 1);

    h.store.hold_checkpoints();
    let manager = Arc::clone(&h.manager);
    let shutdown = tokio::spawn(async move { manager.shutdown().await });
    wait_until(
        || h.store.checkpoints() == 1,
        "the dirty room's held checkpoint",
    )
    .await;

    // Shutdown is under way: a route to a new asset is refused 1001 and opens nothing.
    let other = h.new_asset();
    let bob = h.member_on(other, h.org, DocRole::Editor, "Bob");
    let mut bob_client = h.open_on(&bob, other);
    bob_client.expect_close(1001).await;
    assert_eq!(h.store.loads(), 1, "only the first asset ever loaded");

    h.store.release_checkpoints();
    tokio::time::timeout(Duration::from_secs(30), shutdown)
        .await
        .expect("shutdown finishes once the checkpoint is released")
        .expect("shutdown does not panic");
}

#[tokio::test(start_paused = true)]
async fn shutdown_drains_a_checkpoint_spawned_by_a_room_that_just_ended() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("saved"));
    assert_eq!(ada_client.expect_ack().await, 1);

    // The room ends on its grace and spawns a checkpoint held by the store; no room is open
    // by the time shutdown starts.
    h.store.hold_checkpoints();
    ada_client.hang_up();
    h.settle().await;
    tokio::time::advance(CollabConfig::default().join_grace + Duration::from_secs(1)).await;
    h.settle().await;
    wait_until(
        || h.store.checkpoints() == 1,
        "the ended room's held checkpoint",
    )
    .await;

    let manager = Arc::clone(&h.manager);
    let shutdown = tokio::spawn(async move { manager.shutdown().await });
    turns().await;
    assert!(
        !shutdown.is_finished(),
        "shutdown waits for the checkpoint even with no room open"
    );

    h.store.release_checkpoints();
    tokio::time::timeout(Duration::from_secs(30), shutdown)
        .await
        .expect("shutdown finishes once the checkpoint is released")
        .expect("shutdown does not panic");
}
