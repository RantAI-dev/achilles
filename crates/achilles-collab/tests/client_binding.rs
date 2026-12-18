#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 3: a client id is bound to a user only for ranges above the room's state vector, and
//! only after the commit succeeded. Re-sending blocks the room already has claims nothing, and
//! a failed append binds nothing.

mod support;

use achilles_collab::access::DocRole;
use achilles_crdt::CrdtError;
use support::{AppendFault, Client, GENERATION, Harness, Peer};
use yrs::Update;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;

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

/// Merges two updates into one, as a client resending its whole state would.
fn merged(first: &[u8], second: &[u8]) -> Vec<u8> {
    let mut update = Update::decode_v1(first).expect("a valid update");
    update.merge(Update::decode_v1(second).expect("a valid update"));
    update.encode_v1()
}

#[tokio::test(start_paused = true)]
async fn resending_stored_blocks_does_not_take_over_their_client_id() {
    let h = Harness::new();
    let seeded = Peer::new(7).paragraph("from ada");
    h.store.seed(seeded.clone());
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    // Bob sends Ada's stored blocks back (client 7, entirely at or below the room's clock)
    // together with a fresh block of his own (client 9).
    let resend = merged(&seeded, &Peer::new(9).paragraph("bob fresh"));
    bob_client.update(GENERATION, resend);
    assert_eq!(bob_client.expect_ack().await, 2, "the seed was seq 1");
    ada_client.expect_update().await;
    // Ada's own next block on client 7 is hers to write.
    let ada_peer = Peer::new(7);
    ada_peer.apply(&seeded);
    ada_client.update(GENERATION, ada_peer.paragraph("ada again"));
    assert_eq!(
        ada_client.expect_ack().await,
        3,
        "client 7 was never claimed by Bob"
    );
}

#[tokio::test(start_paused = true)]
async fn a_failed_commit_binds_no_client_id() {
    let h = Harness::new();
    let bob = h.member(DocRole::Editor, "Bob");
    let ada = h.member(DocRole::Editor, "Ada");
    let mut bob_client = joined(&h, &bob).await;
    let mut ada_client = joined(&h, &ada).await;
    h.store.queue_append(AppendFault::Fail(other_error()));
    bob_client.update(GENERATION, Peer::new(9).paragraph("bob lost"));
    bob_client.expect_close(1013).await;
    // The room rebuilt without Bob's block, so client 9 is unbound: Ada may write it first.
    ada_client.update(GENERATION, Peer::new(9).paragraph("ada claims"));
    assert_eq!(
        ada_client.expect_ack().await,
        1,
        "the failed commit bound nothing"
    );
}
