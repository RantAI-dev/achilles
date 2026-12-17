#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the commit step and of the store errors (W4-3 PR B, plan items 12 and 13):
//! the order of the append and the relay, the no-change ACK, the errors that close one member or
//! every member, the rebuild diff after a lost reply, the 10 s store timeout, and the frames a closed
//! member had queued. Written before the build; do not edit to make a test pass.

mod support;

use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_crdt::CrdtError;
use support::{AppendFault, Client, GENERATION, Harness, Peer};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &achilles_auth::SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// A store failure the room treats as "any other error".
fn other_error() -> CrdtError {
    CrdtError::Db(sqlx::Error::PoolTimedOut)
}

#[tokio::test(start_paused = true)]
async fn a_valid_update_is_stored_before_the_peer_hears_it_and_the_sender_gets_the_store_seq() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let update = Peer::new(1).paragraph("hi");
    ada_client.update(GENERATION, update.clone());
    let relayed = bob_client.expect_update().await;
    assert_eq!(relayed, update);
    assert_eq!(
        h.store.committed(),
        vec![update.clone()],
        "the store held the update when the peer received it"
    );
    assert_eq!(ada_client.expect_ack().await, 1);
}

#[tokio::test(start_paused = true)]
async fn an_update_that_changes_nothing_is_acked_without_an_append() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    let update = Peer::new(1).paragraph("once");
    client.update(GENERATION, update.clone());
    assert_eq!(client.expect_ack().await, 1);
    client.update(GENERATION, update);
    assert_eq!(client.expect_ack().await, 1);
    assert_eq!(h.store.append_attempts(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_stale_generation_at_the_store_closes_every_member_4409() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    h.store.set_generation(2);
    ada_client.update(GENERATION, Peer::new(1).paragraph("late"));
    ada_client.expect_close(4409).await;
    bob_client.expect_close(4409).await;
}

#[tokio::test(start_paused = true)]
async fn an_asset_trashed_at_the_store_closes_every_member_4403() {
    let h = Harness::new();
    h.store
        .queue_append(AppendFault::Fail(CrdtError::AssetTrashed));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("gone"));
    ada_client.expect_close(4403).await;
    bob_client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn an_asset_not_found_at_the_store_closes_every_member_4403() {
    let h = Harness::new();
    h.store
        .queue_append(AppendFault::Fail(CrdtError::AssetNotFound));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("missing"));
    ada_client.expect_close(4403).await;
    bob_client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn another_store_error_closes_only_the_sender_and_the_others_stay() {
    let h = Harness::new();
    h.store.queue_append(AppendFault::Fail(other_error()));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("failed"));
    ada_client.expect_close(1013).await;
    bob_client.update(GENERATION, Peer::new(2).paragraph("works"));
    assert_eq!(bob_client.expect_ack().await, 1);
}

#[tokio::test(start_paused = true)]
async fn a_commit_whose_reply_was_lost_reaches_the_others_as_the_rebuild_diff() {
    let h = Harness::new();
    h.store
        .queue_append(AppendFault::CommitThenFail(other_error()));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let synced = bob_client.expect_sync().await;
    let bob_peer = Peer::new(3);
    bob_peer.apply(&synced.diff);
    ada_client.update(GENERATION, Peer::new(1).paragraph("lost reply"));
    ada_client.expect_close(1013).await;
    let diff = bob_client.expect_update().await;
    bob_peer.apply(&diff);
    assert_eq!(bob_peer.texts(), vec!["lost reply".to_owned()]);
}

#[tokio::test(start_paused = true)]
async fn two_consecutive_store_failures_close_every_member_1013() {
    let h = Harness::new();
    h.store.queue_append(AppendFault::Fail(other_error()));
    h.store.queue_append(AppendFault::Fail(other_error()));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("first failure"));
    ada_client.expect_close(1013).await;
    bob_client.update(GENERATION, Peer::new(2).paragraph("second failure"));
    bob_client.expect_close(1013).await;
}

#[tokio::test(start_paused = true)]
async fn an_append_that_hangs_past_the_store_timeout_is_an_error() {
    let h = Harness::new();
    h.store.queue_append(AppendFault::Hang);
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    client.update(GENERATION, Peer::new(1).paragraph("stuck"));
    h.settle().await;
    tokio::time::advance(CollabConfig::default().store_timeout + Duration::from_millis(1)).await;
    client.expect_close(1013).await;
    assert_eq!(h.store.append_attempts(), 1);
}

#[tokio::test(start_paused = true)]
async fn frames_a_member_queued_behind_its_violation_are_dropped_unprocessed() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    client.update(GENERATION, Peer::new(1).bad_element());
    client.update(
        GENERATION,
        Peer::new(2).paragraph("queued behind the violation"),
    );
    client.expect_close(4400).await;
    assert_eq!(h.store.append_attempts(), 0);
    assert!(h.store.committed().is_empty());
}
