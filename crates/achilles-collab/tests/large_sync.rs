#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 14: a large join SYNC (estimated size above 256 KiB) arrives whole, and no later
//! update lands inside it: adding the member and computing its SYNC stay one actor step, so
//! the joiner sees SYNC first, then every later update, in order. (That the encode runs on
//! the blocking pool is not observable from here.)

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
async fn the_joiner_reads_the_whole_sync_before_any_later_update() {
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
    ada_client.update(GENERATION, Peer::new(3).paragraph("after"));
    assert_eq!(ada_client.expect_ack().await, 2);
    let relayed = bob_client.expect_update().await;
    bob_peer.apply(&relayed);
    assert_eq!(
        bob_peer.texts(),
        vec![filler.clone(), "after".to_owned()],
        "the update landed after the sync, never inside it"
    );
}
