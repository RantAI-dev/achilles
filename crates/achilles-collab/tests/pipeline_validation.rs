#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the update pipeline's checks, in the order the room runs them (W4-3 PR B,
//! plan item 11): the empty update, the sender's role, the generation, the size caps, decoding, the
//! missing predecessors, client id ownership, blob references and a panic in validation. Written
//! before the build; do not edit to make a test pass.

mod support;

use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_crdt::BlobCheckError;
use support::{Client, GENERATION, Harness, Peer, TestHandler};
use uuid::Uuid;

/// The Yjs v1 encoding of an update with no blocks and no deletes: a zero client count twice.
const EMPTY_UPDATE: [u8; 2] = [0x00, 0x00];

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &achilles_auth::SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn an_empty_update_is_acked_for_a_viewer_before_any_other_check() {
    let h = Harness::new();
    let viewer = h.member(DocRole::Viewer, "Vic");
    let mut client = joined(&h, &viewer).await;
    client.update(GENERATION, EMPTY_UPDATE.to_vec());
    assert_eq!(client.expect_ack().await, 0);
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_viewer_or_commenter_update_closes_4403_and_stores_nothing() {
    let h = Harness::new();
    for role in [DocRole::Viewer, DocRole::Commenter] {
        let session = h.member(role, "Reader");
        let mut client = joined(&h, &session).await;
        client.update(GENERATION, Peer::new(1).paragraph("nope"));
        client.expect_close(4403).await;
    }
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_update_with_a_generation_that_is_not_the_rooms_closes_4409() {
    let h = Harness::new();
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(999, Peer::new(1).paragraph("stale"));
    client.expect_close(4409).await;
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_update_longer_than_max_update_bytes_closes_1009() {
    let update = Peer::new(1).paragraph(&"a".repeat(2000));
    let handler = TestHandler::with_limits(1000, 8_388_608);
    let h = Harness::with_parts(CollabConfig::default(), handler);
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(GENERATION, update);
    client.expect_close(1009).await;
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_update_of_exactly_max_update_bytes_is_accepted() {
    let update = Peer::new(1).paragraph("exactly the cap");
    let handler = TestHandler::with_limits(update.len(), 8_388_608);
    let h = Harness::with_parts(CollabConfig::default(), handler);
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(GENERATION, update);
    assert_eq!(client.expect_ack().await, 1);
}

#[tokio::test(start_paused = true)]
async fn an_insert_that_takes_the_document_past_max_document_bytes_closes_1009() {
    let handler = TestHandler::with_limits(1_048_576, 4096);
    let h = Harness::with_parts(CollabConfig::default(), handler);
    h.store.seed(Peer::new(1).paragraph(&"s".repeat(3000)));
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(GENERATION, Peer::new(9).paragraph(&"n".repeat(2000)));
    client.expect_close(1009).await;
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_delete_only_update_passes_even_when_the_document_is_at_its_cap() {
    let handler = TestHandler::with_limits(1_048_576, 4096);
    let h = Harness::with_parts(CollabConfig::default(), handler);
    h.store.seed(Peer::new(1).paragraph(&"s".repeat(4000)));
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    let synced = client.expect_sync().await;
    let peer = Peer::new(2);
    peer.apply(&synced.diff);
    client.update(GENERATION, peer.delete_first_block());
    assert_eq!(client.expect_ack().await, 2);
}

#[tokio::test(start_paused = true)]
async fn bytes_that_are_not_a_yjs_update_close_4400() {
    let h = Harness::new();
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(GENERATION, vec![0xFF; 16]);
    client.expect_close(4400).await;
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn an_update_with_a_clock_gap_from_the_room_closes_4400_and_appends_nothing() {
    let h = Harness::new();
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    let peer = Peer::new(5);
    let first = peer.paragraph("a");
    let _skipped = peer.paragraph("b");
    let third = peer.paragraph("c");
    client.update(GENERATION, first);
    assert_eq!(client.expect_ack().await, 1);
    client.update(GENERATION, third);
    client.expect_close(4400).await;
    assert_eq!(h.store.committed().len(), 1);
    assert_eq!(h.store.append_attempts(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_client_id_written_by_one_user_cannot_be_written_by_another_above_the_rooms_clock() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let ada_peer = Peer::new(7);
    ada_client.update(GENERATION, ada_peer.paragraph("from ada"));
    assert_eq!(ada_client.expect_ack().await, 1);
    let mut bob_client = h.open(&bob);
    let synced = bob_client.expect_sync().await;
    let bob_peer = Peer::new(7);
    bob_peer.apply(&synced.diff);
    bob_client.update(GENERATION, bob_peer.paragraph("from bob"));
    bob_client.expect_close(4400).await;
    assert_eq!(h.store.committed().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn the_user_who_first_wrote_a_client_id_may_keep_writing_it() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    let peer = Peer::new(7);
    client.update(GENERATION, peer.paragraph("first"));
    assert_eq!(client.expect_ack().await, 1);
    client.update(GENERATION, peer.paragraph("second"));
    assert_eq!(client.expect_ack().await, 2);
}

#[tokio::test(start_paused = true)]
async fn an_update_that_is_not_a_document_block_closes_4400_and_the_peer_hears_nothing() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let loads_before = h.store.loads();
    ada_client.update(GENERATION, Peer::new(1).bad_element());
    ada_client.expect_close(4400).await;
    bob_client.expect_quiet(Duration::from_secs(1)).await;
    assert_eq!(h.store.committed().len(), 0);
    assert_eq!(h.store.append_attempts(), 0);
    let valid = Peer::new(2);
    bob_client.update(GENERATION, valid.paragraph("fine"));
    assert_eq!(bob_client.expect_ack().await, 1);
    assert_eq!(
        h.store.loads(),
        loads_before + 1,
        "the room reloads before the next update"
    );
}

#[tokio::test(start_paused = true)]
async fn a_blob_reference_the_organization_does_not_own_closes_4400_and_appends_nothing() {
    let h = Harness::new();
    h.handler.set_blob_result(Err(BlobCheckError::NotInOrg));
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(
        GENERATION,
        Peer::new(1).paragraph_referencing(Uuid::now_v7()),
    );
    client.expect_close(4400).await;
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_blob_check_that_cannot_answer_closes_the_sender_1013_and_the_room_reloads() {
    let h = Harness::new();
    h.handler.set_blob_result(Err(BlobCheckError::Unavailable));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let loads_before = h.store.loads();
    ada_client.update(
        GENERATION,
        Peer::new(1).paragraph_referencing(Uuid::now_v7()),
    );
    ada_client.expect_close(1013).await;
    h.handler.set_blob_result(Ok(()));
    bob_client.update(GENERATION, Peer::new(2).paragraph("still here"));
    assert_eq!(bob_client.expect_ack().await, 1);
    assert_eq!(h.store.loads(), loads_before + 1);
}

#[tokio::test(start_paused = true)]
async fn a_blob_is_checked_once_per_room_not_once_per_update() {
    let h = Harness::new();
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    let blob = Uuid::now_v7();
    let peer = Peer::new(1);
    client.update(GENERATION, peer.paragraph_referencing(blob));
    assert_eq!(client.expect_ack().await, 1);
    client.update(GENERATION, peer.paragraph_referencing(blob));
    assert_eq!(client.expect_ack().await, 2);
    assert_eq!(h.handler.blob_checks(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_panic_in_validation_closes_the_sender_4400_and_the_room_keeps_serving_the_others() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    h.handler.panic_next_validation();
    ada_client.update(GENERATION, Peer::new(1).paragraph("boom"));
    ada_client.expect_close(4400).await;
    bob_client.update(GENERATION, Peer::new(2).paragraph("fine"));
    assert_eq!(bob_client.expect_ack().await, 1);
}
