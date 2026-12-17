#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of a room's lifecycle: when a dropped room checkpoints, the close_asset and
//! shutdown paths, the checkpoint semaphore, and the strikes that refuse a join (W4-3 PR B, plan
//! items 16, 19 and 20). Written before the build; do not edit to make a test pass.

mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_crdt::CrdtError;
use support::{AppendFault, Client, GENERATION, Harness, Peer};

/// Long enough that every timer of the room, the grace included, has fired.
const SETTLED: Duration = Duration::from_secs(60);

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// A store failure the room treats as "any other error".
fn other_error() -> CrdtError {
    CrdtError::Db(sqlx::Error::PoolTimedOut)
}

/// Rate limits high enough that the test's own traffic never trips them.
fn generous() -> CollabConfig {
    CollabConfig {
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    }
}

#[tokio::test(start_paused = true)]
async fn the_last_member_leaving_checkpoints_once_after_the_grace() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    client.update(GENERATION, Peer::new(1).paragraph("kept"));
    assert_eq!(client.expect_ack().await, 1);
    client.hang_up();
    h.settle().await;
    let grace = CollabConfig::default().join_grace;
    tokio::time::advance(grace - Duration::from_millis(100)).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 0, "the grace is not over");
    tokio::time::advance(Duration::from_millis(200)).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1);
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1, "the room checkpoints once");
}

#[tokio::test(start_paused = true)]
async fn a_member_rejoining_inside_the_grace_keeps_the_room_and_checkpoints_nothing() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut first = joined(&h, &ada).await;
    first.update(GENERATION, Peer::new(1).paragraph("one"));
    assert_eq!(first.expect_ack().await, 1);
    first.hang_up();
    h.settle().await;
    tokio::time::advance(Duration::from_secs(2)).await;
    let mut second = joined(&h, &bob).await;
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 0);
    assert_eq!(h.store.loads(), 1, "the room stayed loaded");
    second.hang_up();
    h.settle().await;
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_stale_generation_drops_the_room_without_a_checkpoint() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    h.store.set_generation(2);
    client.update(GENERATION, Peer::new(1).paragraph("late"));
    client.expect_close(4409).await;
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 0);
}

#[tokio::test(start_paused = true)]
async fn close_asset_closes_every_member_4409_and_drops_the_room_without_a_checkpoint() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Viewer, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    h.manager.close_asset(h.asset).await;
    ada_client.expect_close(4409).await;
    bob_client.expect_close(4409).await;
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 0);
}

#[tokio::test(start_paused = true)]
async fn two_consecutive_append_failures_drop_the_room_and_checkpoint_it() {
    let h = Harness::new();
    h.store.queue_append(AppendFault::Fail(other_error()));
    h.store.queue_append(AppendFault::Fail(other_error()));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("first"));
    ada_client.expect_close(1013).await;
    bob_client.update(GENERATION, Peer::new(2).paragraph("second"));
    bob_client.expect_close(1013).await;
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_revocation_that_closes_the_last_member_drops_the_room_and_checkpoints_it() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    h.access.revoke(h.asset, ada.user_id);
    tokio::time::advance(CollabConfig::default().revalidate_interval + Duration::from_millis(1))
        .await;
    client.expect_close(4403).await;
    tokio::time::advance(SETTLED).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1);
}

#[tokio::test(start_paused = true)]
async fn shutdown_checkpoints_every_room_whether_or_not_it_appended() {
    let h = Harness::with_config(generous());
    let second_asset = h.new_asset();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member_on(second_asset, h.org, DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = h.open_on(&bob, second_asset);
    bob_client.expect_sync().await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("saved"));
    assert_eq!(ada_client.expect_ack().await, 1);
    h.manager.shutdown().await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 2);
}

#[tokio::test(start_paused = true)]
async fn checkpoints_run_two_at_a_time() {
    let config = CollabConfig {
        join_grace: Duration::ZERO,
        ..generous()
    };
    let h = Harness::with_config(config);
    h.store.hold_checkpoints();
    let mut clients = Vec::new();
    for _ in 0..3 {
        let asset = h.new_asset();
        let session = h.member_on(asset, h.org, DocRole::Editor, "Ada");
        let mut client = h.open_on(&session, asset);
        client.expect_sync().await;
        clients.push(client);
    }
    for client in &mut clients {
        client.hang_up();
    }
    tokio::time::advance(Duration::from_secs(1)).await;
    h.settle().await;
    assert_eq!(
        h.store.checkpoints(),
        2,
        "a third checkpoint waits for a permit"
    );
    h.store.release_checkpoints();
    tokio::time::advance(Duration::from_secs(1)).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 3);
}

/// Three frames that each cause a 4400 from one user on one asset: a strike each. Each socket closes
/// with 4400, so each strike is a new socket. The strikes are `gaps` apart.
async fn three_strikes(h: &Harness, session: &SessionContext, gaps: Duration) {
    for strike in 0..3 {
        let mut client = joined(h, session).await;
        client.update(GENERATION, vec![0xFF; 16]);
        client.expect_close(4400).await;
        if strike < 2 {
            tokio::time::advance(gaps).await;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn three_strikes_in_five_minutes_refuse_a_join_until_five_minutes_after_the_third() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    three_strikes(&h, &ada, Duration::from_secs(60)).await;
    let ban = CollabConfig::default().strike_ban;
    let mut refused = h.open(&ada);
    refused.expect_close(4429).await;
    tokio::time::advance(ban - Duration::from_secs(2)).await;
    let mut still_refused = h.open(&ada);
    still_refused.expect_close(4429).await;
    tokio::time::advance(Duration::from_secs(4)).await;
    let mut admitted = h.open(&ada);
    admitted.expect_sync().await;
}

#[tokio::test(start_paused = true)]
async fn strikes_survive_the_room_being_dropped() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    three_strikes(&h, &ada, Duration::from_secs(1)).await;
    tokio::time::advance(CollabConfig::default().join_grace * 4).await;
    h.settle().await;
    let mut refused = h.open(&ada);
    refused.expect_close(4429).await;
}
