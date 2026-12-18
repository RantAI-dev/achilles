#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 9: the document size rule. A document edited down re-encodes before an insert is
//! refused, so a full document can be emptied and written to again; the re-encode must not
//! happen on every update while typing near the cap (pinned by unit tests in
//! `src/room/pipeline.rs`).

mod support;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{GENERATION, Harness, Peer, TestHandler};

/// Loads a document just under the cap, deletes every block, then inserts 2 KB: accepted. The
/// room's size estimate still counts the deleted content until it re-encodes, which the delete
/// since the last encode must trigger before the insert is refused.
#[tokio::test(start_paused = true)]
async fn an_insert_after_deleting_every_block_is_accepted() {
    let handler = TestHandler::with_limits(1_048_576, 8192);
    let h = Harness::with_parts(CollabConfig::default(), handler);
    let seeded = Peer::new(1).paragraph(&"s".repeat(7000));
    h.store.seed(seeded);
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    let synced = client.expect_sync().await;
    let peer = Peer::new(2);
    peer.apply(&synced.diff);
    client.update(GENERATION, peer.delete_first_block());
    assert_eq!(client.expect_ack().await, 2, "the seed was seq 1");
    client.update(GENERATION, peer.paragraph(&"x".repeat(2000)));
    assert_eq!(
        client.expect_ack().await,
        3,
        "the edited-down document took the insert"
    );
}
