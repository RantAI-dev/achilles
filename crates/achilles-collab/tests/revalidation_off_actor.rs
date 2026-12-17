#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 5: revalidation checks run off the room actor. Updates keep flowing while a check
//! hangs, one round at a time runs at most eight checks, and rechecks asked for during a
//! round merge into a single next round whose `done` fires only after it is applied.

mod support;

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use support::{Client, GENERATION, Harness, Peer};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn updates_are_handled_while_an_access_check_hangs() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let joined_checks = h.access.checks_entered();
    h.access.hold_checks();
    let manager = Arc::clone(&h.manager);
    let user = ada.user_id;
    let asset = h.asset;
    let rechecking = tokio::spawn(async move {
        manager
            .recheck(RecheckScope::AssetUser {
                asset_id: asset,
                user_id: user,
            })
            .await;
    });
    h.settle().await;
    assert_eq!(
        h.access.checks_entered() - joined_checks,
        1,
        "the round's check is hanging open"
    );
    let started = tokio::time::Instant::now();
    bob_client.update(GENERATION, Peer::new(1).paragraph("unblocked"));
    assert_eq!(bob_client.expect_ack().await, 1);
    assert!(
        started.elapsed() < CollabConfig::default().store_timeout,
        "the ack waited {} for a hanging check",
        started.elapsed().as_secs()
    );
    ada_client.expect_update().await;
    h.access.release_checks();
    rechecking.await.expect("the recheck completes");
    ada_client.update(GENERATION, Peer::new(2).paragraph("still on"));
    assert_eq!(
        ada_client.expect_ack().await,
        2,
        "Ada's access was never in doubt"
    );
}

#[tokio::test(start_paused = true)]
async fn rechecks_asked_for_during_a_round_merge_into_one_next_round() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;
    let joined_checks = h.access.checks_entered();
    h.access.hold_checks();
    let scope = RecheckScope::AssetUser {
        asset_id: h.asset,
        user_id: ada.user_id,
    };
    let mut rounds = Vec::new();
    for _ in 0..3 {
        let manager = Arc::clone(&h.manager);
        rounds.push(tokio::spawn(async move { manager.recheck(scope).await }));
    }
    h.settle().await;
    assert_eq!(
        h.access.checks_entered() - joined_checks,
        1,
        "one round is in flight"
    );
    assert!(
        rounds.iter().all(|round| !round.is_finished()),
        "no done fires while its round has not been applied"
    );
    h.access.release_checks();
    for round in rounds {
        round.await.expect("every recheck completes");
    }
    assert_eq!(
        h.access.checks_entered() - joined_checks,
        2,
        "the two later rechecks merged into a single next round"
    );
    ada_client.update(GENERATION, Peer::new(1).paragraph("still here"));
    assert_eq!(ada_client.expect_ack().await, 1);
}

#[tokio::test(start_paused = true)]
async fn at_most_eight_checks_of_a_room_run_at_once() {
    let h = Harness::new();
    let mut clients = Vec::new();
    for _ in 0..12 {
        let session = h.member(DocRole::Editor, "Member");
        clients.push(joined(&h, &session).await);
    }
    let joined_checks = h.access.checks_entered();
    h.access.hold_checks();
    let manager = Arc::clone(&h.manager);
    let asset = h.asset;
    let rechecking = tokio::spawn(async move {
        manager
            .recheck(RecheckScope::Asset { asset_id: asset })
            .await;
    });
    h.settle().await;
    assert_eq!(
        h.access.checks_entered() - joined_checks,
        8,
        "the ninth check waits for a slot"
    );
    assert!(h.access.max_concurrent_checks() <= 8);
    h.access.release_checks();
    rechecking.await.expect("the recheck completes");
    assert_eq!(
        h.access.checks_entered() - joined_checks,
        12,
        "every member was checked"
    );
    assert!(
        h.access.max_concurrent_checks() <= 8,
        "at most eight ran at once, saw {}",
        h.access.max_concurrent_checks()
    );
    // The room still serves afterwards.
    let mut first = clients.into_iter().next().expect("a member");
    first.update(GENERATION, Peer::new(1).paragraph("alive"));
    assert_eq!(first.expect_ack().await, 1);
}
