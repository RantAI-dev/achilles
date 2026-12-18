#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A rebuild of a large document reaches the members whole (W4-3, second review): the diff
//! for the members is encoded on the blocking pool above the join threshold, and a commit
//! whose reply was lost still reaches them through it.

mod support;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_crdt::CrdtError;
use support::{AppendFault, Client, GENERATION, Harness, Peer};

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

#[tokio::test(start_paused = true)]
async fn a_rebuild_diff_of_a_large_document_reaches_the_members_whole() {
    let h = Harness::new();
    let filler = "x".repeat(300_000);
    h.store.seed(Peer::new(1).paragraph(&filler));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = h.open(&bob);
    let synced = bob_client.expect_sync().await;
    let bob_peer = Peer::new(2);
    bob_peer.apply(&synced.diff);
    assert_eq!(bob_peer.texts(), vec![filler.clone()]);

    // The append commits but its reply is lost: the room rejects Ada, rebuilds from the
    // store, and sends Bob the difference he is missing.
    h.store
        .queue_append(AppendFault::CommitThenFail(other_error()));
    ada_client.update(GENERATION, Peer::new(3).paragraph("after"));
    ada_client.expect_close(1013).await;
    let relayed = bob_client.expect_update().await;
    bob_peer.apply(&relayed);
    assert_eq!(bob_peer.texts(), vec![filler, "after".to_owned()]);
    assert_eq!(h.store.loads(), 2, "the room rebuilt from the store");
}
