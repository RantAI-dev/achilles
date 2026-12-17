#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A delete inside a paragraph is a change even though the state vector does not move (W4-3
//! pipeline): it is stored, acknowledged with a new seq and broadcast, never acked as a no-op.

mod support;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use support::{Client, GENERATION, Harness, Peer};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn deleting_characters_inside_a_paragraph_is_stored_acked_and_broadcast() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = h.open(&bob);
    let synced = bob_client.expect_sync().await;
    let bob_peer = Peer::new(2);
    bob_peer.apply(&synced.diff);

    let peer = Peer::new(1);
    let first = peer.paragraph("hello");
    ada_client.update(GENERATION, first.clone());
    assert_eq!(ada_client.expect_ack().await, 1);
    bob_peer.apply(&bob_client.expect_update().await);

    let deletion = peer.delete_in_first_paragraph(1, 2);
    ada_client.update(GENERATION, deletion.clone());
    assert_eq!(
        ada_client.expect_ack().await,
        2,
        "a delete is stored under a new seq, not acked as a no-op"
    );
    assert_eq!(h.store.committed(), vec![first, deletion.clone()]);
    assert_eq!(bob_client.expect_update().await, deletion);
    bob_peer.apply(&deletion);
    assert_eq!(bob_peer.texts(), vec!["hlo"]);
}
