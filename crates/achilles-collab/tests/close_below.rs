#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of `close_asset_below`: a late answer about a restore closes a room of the old
//! generation and leaves a room of the new one alone. Written before the build; do not edit to make a
//! test pass.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::protocol::ServerFrame;
use achilles_crdt::CrdtError;
use support::{AppendFault, EMPTY_STATE_VECTOR, GENERATION, Harness, Peer};

#[tokio::test(start_paused = true)]
async fn a_room_below_the_generation_is_closed_4409_without_a_checkpoint() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_sync().await;
    client.update(GENERATION, Peer::new(1).paragraph("before the restore"));
    assert_eq!(client.expect_ack().await, 1);
    h.manager.close_asset_below(h.asset, GENERATION + 1).await;
    client.expect_close(4409).await;
    tokio::time::advance(Duration::from_secs(60)).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_room_of_the_generation_keeps_its_members() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_sync().await;
    h.manager.close_asset_below(h.asset, GENERATION).await;
    client.update(GENERATION, Peer::new(1).paragraph("after the restore"));
    assert_eq!(client.expect_ack().await, 1);
}

#[tokio::test(start_paused = true)]
async fn a_loading_room_that_finds_the_generation_stays_open() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    h.store.set_generation(GENERATION + 1);
    h.store.hold_loads();
    let mut client = h.connect();
    client.auth(&h.ticket_for(&ada, h.asset));
    client.hello(GENERATION + 1, EMPTY_STATE_VECTOR.to_vec());
    h.settle().await;
    let closing = tokio::spawn({
        let (manager, asset) = (Arc::clone(&h.manager), h.asset);
        async move { manager.close_asset_below(asset, GENERATION + 1).await }
    });
    h.settle().await;
    h.store.release_loads();
    assert!(matches!(
        client.frame().await,
        ServerFrame::Sync { generation, .. } if generation == GENERATION + 1
    ));
    closing.await.unwrap();
    client.update(GENERATION + 1, Peer::new(1).paragraph("after the restore"));
    assert!(matches!(
        client.frame().await,
        ServerFrame::Ack { seq: 1, .. }
    ));
}

/// Someone who already knows the new generation may reach the old room just before it closes.
#[tokio::test(start_paused = true)]
async fn a_join_of_the_generation_queued_behind_the_close_gets_a_fresh_room() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut old = h.open(&ada);
    old.expect_sync().await;
    // The append keeps the room busy, so what comes next queues behind it.
    h.store.set_append_delay(Duration::from_secs(1));
    old.update(GENERATION, Peer::new(1).paragraph("before the restore"));
    h.settle().await;
    let closing = tokio::spawn({
        let (manager, asset) = (Arc::clone(&h.manager), h.asset);
        async move { manager.close_asset_below(asset, GENERATION + 1).await }
    });
    h.settle().await;
    let mut new = h.connect();
    new.auth(&h.ticket_for(&bob, h.asset));
    new.hello(GENERATION + 1, EMPTY_STATE_VECTOR.to_vec());
    h.settle().await;
    h.store.hold_loads();
    old.expect_close(4409).await;
    closing.await.unwrap();
    h.store.set_generation(GENERATION + 1);
    h.store.release_loads();
    assert!(matches!(
        new.frame().await,
        ServerFrame::Sync { generation, .. } if generation == GENERATION + 1
    ));
}

/// The restore commits while the old room's own append waits for it, so the room learns of the new
/// generation from the store, before the close that is queued.
#[tokio::test(start_paused = true)]
async fn a_join_of_the_generation_queued_behind_a_stale_append_gets_a_fresh_room() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut old = h.open(&ada);
    old.expect_sync().await;
    h.store.set_append_delay(Duration::from_secs(1));
    old.update(GENERATION, Peer::new(1).paragraph("during the restore"));
    h.settle().await;
    h.store.set_generation(GENERATION + 1);
    let mut new = h.connect();
    new.auth(&h.ticket_for(&bob, h.asset));
    new.hello(GENERATION + 1, EMPTY_STATE_VECTOR.to_vec());
    h.settle().await;
    old.expect_close(4409).await;
    assert!(matches!(
        new.frame().await,
        ServerFrame::Sync { generation, .. } if generation == GENERATION + 1
    ));
}

/// The same, found by the reload that follows a failed append.
#[tokio::test(start_paused = true)]
async fn a_join_of_the_generation_queued_behind_a_stale_reload_gets_a_fresh_room() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut writer = h.open(&ada);
    writer.expect_sync().await;
    let mut reader = h.open(&ada);
    reader.expect_sync().await;
    h.store.hold_loads();
    h.store
        .queue_append(AppendFault::Fail(CrdtError::SnapshotUnavailable));
    writer.update(GENERATION, Peer::new(1).paragraph("during the restore"));
    h.settle().await;
    h.store.set_generation(GENERATION + 1);
    let mut new = h.connect();
    new.auth(&h.ticket_for(&bob, h.asset));
    new.hello(GENERATION + 1, EMPTY_STATE_VECTOR.to_vec());
    h.settle().await;
    h.store.release_loads();
    reader.expect_close(4409).await;
    assert!(matches!(
        new.frame().await,
        ServerFrame::Sync { generation, .. } if generation == GENERATION + 1
    ));
}
