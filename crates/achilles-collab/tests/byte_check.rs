#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The byte-level pipeline check (W4-3, pipeline order): the wire decoder refuses the bytes
//! before yrs sees them, and the handler's `check_update` refuses a decoded update before it is
//! applied. Both refusals close the sender with 4400, store nothing, broadcast nothing and leave
//! the room unrebuilt, because nothing was applied.

mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use support::{Client, GENERATION, Harness, Next, Peer};

const SHORT: Duration = Duration::from_millis(200);

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// An `Any` update nested 100,000 arrays deep: tag 117 (array) with one child, repeated, then a
/// null (tag 126). yrs's decoder walks this recursively; the wire decoder refuses it by depth.
fn deep_any_update() -> Vec<u8> {
    let mut bytes = vec![
        1, // one client
        1, // one block
        5, // client id
        0, // start clock
        8, // BLOCK_ANY, no origins
        1, // parent: a root
        7, // root name length
    ];
    bytes.extend_from_slice(b"default");
    bytes.push(1); // one value
    for _ in 0..100_000 {
        bytes.extend_from_slice(&[117, 1]);
    }
    bytes.push(126); // null
    bytes.push(0); // empty delete set
    bytes
}

#[tokio::test(start_paused = true)]
async fn wire_refused_info_bit_closes_4400_and_the_room_serves_another_member() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    assert_eq!(h.store.loads(), 1);

    // A paragraph update yrs accepts (it masks info bit 4 away) but the wire decoder refuses.
    let mut bytes = Peer::new(1).paragraph("hi");
    assert_eq!(&bytes[..4], &[1, 3, 1, 0]);
    bytes[4] |= 0x10;
    ada_client.update(GENERATION, bytes);
    ada_client.expect_close(4400).await;
    assert_eq!(h.store.loads(), 1, "nothing was applied, so no rebuild");
    assert!(h.store.committed().is_empty());

    // The room still serves another member, storing from seq 1.
    let mut bob_client = joined(&h, &bob).await;
    let good = Peer::new(2).paragraph("hello");
    bob_client.update(GENERATION, good.clone());
    assert_eq!(bob_client.expect_ack().await, 1);
    assert_eq!(h.store.committed(), vec![good]);
}

#[tokio::test(start_paused = true)]
async fn wire_refused_deep_any_closes_4400_and_the_room_serves_another_member() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    assert_eq!(h.store.loads(), 1);

    ada_client.update(GENERATION, deep_any_update());
    ada_client.expect_close(4400).await;
    assert_eq!(h.store.loads(), 1, "nothing was applied, so no rebuild");
    assert!(h.store.committed().is_empty());

    let mut bob_client = joined(&h, &bob).await;
    let good = Peer::new(2).paragraph("hello");
    bob_client.update(GENERATION, good.clone());
    assert_eq!(bob_client.expect_ack().await, 1);
    assert_eq!(h.store.committed(), vec![good]);
}

#[tokio::test(start_paused = true)]
async fn a_check_update_refusal_closes_4400_stores_nothing_and_needs_no_reload() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    assert_eq!(h.store.loads(), 1);

    h.handler.refuse_next_check_update();
    ada_client.update(GENERATION, Peer::new(1).paragraph("hi"));
    ada_client.expect_close(4400).await;
    assert!(
        h.store.committed().is_empty(),
        "a refused update is not stored"
    );
    assert_eq!(h.store.loads(), 1, "nothing was applied, so no reload");
    assert!(
        matches!(bob_client.next(SHORT).await, Next::Silent),
        "a refused update is not broadcast"
    );

    // The next good update is stored and acked from seq 1.
    let good = Peer::new(2).paragraph("hello");
    bob_client.update(GENERATION, good.clone());
    assert_eq!(bob_client.expect_ack().await, 1);
    assert_eq!(h.store.committed(), vec![good]);
}

#[tokio::test(start_paused = true)]
async fn check_update_runs_before_the_doc_changes() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;

    let peer = Peer::new(1);
    ada_client.update(GENERATION, peer.paragraph("one"));
    assert_eq!(ada_client.expect_ack().await, 1);
    ada_client.update(GENERATION, peer.paragraph("two"));
    assert_eq!(ada_client.expect_ack().await, 2);

    let seen = h.handler.check_update_svs();
    assert_eq!(seen.len(), 2, "one check per applied update");
    assert_eq!(
        seen[0],
        Peer::new(1).state_vector(),
        "the first check saw the empty doc"
    );

    let probe = Peer::new(1);
    probe.paragraph("one");
    assert_eq!(
        seen[1],
        probe.state_vector(),
        "the second check saw the first update applied, and not its own"
    );
}
