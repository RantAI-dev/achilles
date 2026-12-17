#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Focused tests of the update pipeline's predecessor rule and check order (plan item 11, as
//! amended by the review fixes). Each test names the defect it reproduced.

mod support;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{Client, GENERATION, Harness, Peer, TestHandler};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &achilles_auth::SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// Fix 1: a block inserted at index 0 does not depend on the skipped clocks, so it integrates
/// cleanly in yrs even though its clocks leave a gap against the room. It must still be refused:
/// a real Yjs client that later receives the stored update hides everything past the gap.
#[tokio::test(start_paused = true)]
async fn a_gap_against_the_room_is_refused_even_when_the_block_integrates_at_the_start() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let peer = Peer::new(5);
    let first = peer.paragraph("a");
    let _skipped = peer.paragraph("b");
    let at_start = peer.paragraph_at_start("c");
    ada_client.update(GENERATION, first);
    assert_eq!(ada_client.expect_ack().await, 1);
    bob_client.expect_update().await;
    let loads_before = h.store.loads();
    ada_client.update(GENERATION, at_start);
    ada_client.expect_close(4400).await;
    assert_eq!(
        h.store.committed().len(),
        1,
        "the gapped update was not stored"
    );
    assert_eq!(
        h.store.loads(),
        loads_before,
        "nothing was applied, so no rebuild"
    );
    bob_client.update(GENERATION, Peer::new(9).paragraph("fine"));
    assert_eq!(bob_client.expect_ack().await, 2, "the room keeps serving");
    // A later joiner sees only what was stored: "a" and Bob's block, never the gapped "c".
    let grace = h.member(DocRole::Editor, "Grace");
    let mut grace_client = h.open(&grace);
    let synced = grace_client.expect_sync().await;
    let joiner = Peer::new(10);
    joiner.apply(&synced.diff);
    assert_eq!(
        joiner.texts(),
        vec!["a".to_owned(), "fine".to_owned()],
        "the gapped block is absent from the room state"
    );
}

/// Fix 1: one update whose own clocks skip a range (a Skip block inside it) is refused before
/// anything is applied, even though its first range starts at 0.
#[tokio::test(start_paused = true)]
async fn an_internal_clock_gap_inside_one_update_is_refused_before_applying() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;
    let gapped: Vec<u8> =
        include_bytes!("../../achilles-docs/tests/fixtures/gap-internal-skip.bin").to_vec();
    let loads_before = h.store.loads();
    ada_client.update(GENERATION, gapped);
    ada_client.expect_close(4400).await;
    assert!(h.store.committed().is_empty(), "nothing was stored");
    assert_eq!(h.store.append_attempts(), 0);
    assert_eq!(
        h.store.loads(),
        loads_before,
        "nothing was applied, so no rebuild"
    );
}

/// Fix 2: bytes that are not a Yjs update at all still meet the cheap checks first. A viewer's
/// garbage is a role refusal (4403), not a decode failure (4400).
#[tokio::test(start_paused = true)]
async fn undecodable_bytes_from_a_viewer_close_4403_before_any_decode() {
    let h = Harness::new();
    let viewer = h.member(DocRole::Viewer, "Vic");
    let mut client = joined(&h, &viewer).await;
    client.update(GENERATION, vec![0xFF; 16]);
    client.expect_close(4403).await;
    assert_eq!(h.store.append_attempts(), 0);
}

/// Fix 2: an editor's garbage with a stale generation closes 4409, not 4400.
#[tokio::test(start_paused = true)]
async fn undecodable_bytes_with_a_stale_generation_close_4409_before_any_decode() {
    let h = Harness::new();
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(999, vec![0xFF; 16]);
    client.expect_close(4409).await;
    assert_eq!(h.store.append_attempts(), 0);
}

/// Fix 2: garbage longer than the update cap closes 1009, not 4400.
#[tokio::test(start_paused = true)]
async fn oversized_undecodable_bytes_close_1009_before_any_decode() {
    let handler = TestHandler::with_limits(1000, 8_388_608);
    let h = Harness::with_parts(CollabConfig::default(), handler);
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(GENERATION, vec![0xFF; 1001]);
    client.expect_close(1009).await;
    assert_eq!(h.store.append_attempts(), 0);
}

/// Fix 2: the canonical empty update is acknowledged before every other check, generation
/// included.
#[tokio::test(start_paused = true)]
async fn the_empty_update_is_acked_even_with_a_stale_generation() {
    let h = Harness::new();
    let viewer = h.member(DocRole::Viewer, "Vic");
    let mut client = joined(&h, &viewer).await;
    client.update(999, vec![0x00, 0x00]);
    assert_eq!(client.expect_ack().await, 0);
    assert_eq!(h.store.append_attempts(), 0);
}

/// An update that names a client but carries no block and no delete changes nothing: it is
/// acknowledged and stored nowhere. The empty update in a padded form is not canonical: refused.
#[tokio::test(start_paused = true)]
async fn an_update_without_content_is_acked_and_a_padded_empty_one_is_refused() {
    let h = Harness::new();
    let editor = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &editor).await;
    client.update(GENERATION, vec![1, 0, 5, 0, 0]);
    assert_eq!(client.expect_ack().await, 0);
    assert_eq!(h.store.append_attempts(), 0);
    client.update(GENERATION, vec![0x80, 0x00, 0x00]);
    client.expect_close(4400).await;
    assert_eq!(h.store.append_attempts(), 0);
}
