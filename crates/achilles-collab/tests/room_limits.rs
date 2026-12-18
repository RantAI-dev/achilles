#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the caps: the outbound queue of one socket, the room count, the byte cap, the
//! per-organization share and the concurrent room loads (W4-3 PR B, plan items 14, 15 and 21).
//! Written before the build; do not edit to make a test pass.

mod support;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{Client, GENERATION, Harness, Peer};
use uuid::Uuid;

/// Rate limits high enough that a test's own traffic never trips them.
fn generous() -> CollabConfig {
    CollabConfig {
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    }
}

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// A text of `bytes` characters: one update of about that many bytes.
fn text(bytes: usize) -> String {
    "x".repeat(bytes)
}

#[tokio::test(start_paused = true)]
async fn a_socket_that_never_reads_closes_1013_once_its_queue_passes_its_byte_cap() {
    let h = Harness::with_config(generous());
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    bob_client.stall();
    let peer = Peer::new(1);
    // 70 updates of 64 KiB are 4.4 MB, past the 4 MiB queue; each one is acked to Ada, who reads.
    for _ in 0..70 {
        ada_client.update(GENERATION, peer.paragraph(&text(64 * 1024)));
        ada_client.expect_ack().await;
    }
    bob_client.resume();
    bob_client.expect_close(1013).await;
    ada_client.update(GENERATION, peer.paragraph("after"));
    assert_eq!(ada_client.expect_ack().await, 71, "the others keep working");
}

#[tokio::test(start_paused = true)]
async fn a_join_past_max_rooms_closes_1013_and_the_open_rooms_keep_working() {
    let h = Harness::with_config(CollabConfig {
        max_rooms: 1,
        ..generous()
    });
    let ada = h.member(DocRole::Editor, "Ada");
    let mut first = joined(&h, &ada).await;
    let second_asset = h.new_asset();
    let grace = h.member_on(second_asset, h.org, DocRole::Editor, "Grace");
    let mut second = h.open_on(&grace, second_asset);
    second.expect_close(1013).await;
    first.update(GENERATION, Peer::new(1).paragraph("still here"));
    assert_eq!(first.expect_ack().await, 1);
}

#[tokio::test(start_paused = true)]
async fn a_join_whose_room_would_pass_the_byte_cap_closes_1013() {
    let h = Harness::with_config(CollabConfig {
        byte_cap: 500_000,
        ..generous()
    });
    // About 100 KB of document, which the room counts eight times: past the 500 KB cap.
    h.store.seed(Peer::new(1).paragraph(&text(100_000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_close(1013).await;
}

#[tokio::test(start_paused = true)]
async fn a_join_within_the_byte_cap_is_admitted() {
    let h = Harness::with_config(CollabConfig {
        byte_cap: 2_000_000,
        ..generous()
    });
    h.store.seed(Peer::new(1).paragraph(&text(100_000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_sync().await;
}

#[tokio::test(start_paused = true)]
async fn a_join_to_a_room_already_loaded_never_fails_the_byte_check() {
    let h = Harness::with_config(CollabConfig {
        byte_cap: 100_000,
        // The share has its own test; at the default 50% it would refuse the first join here.
        org_share_percent: 100,
        ..generous()
    });
    h.store.seed(Peer::new(1).paragraph(&text(10_000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    // Ada's edits take the room's count past the cap; the room stays open and admits Bob.
    ada_client.update(GENERATION, Peer::new(2).paragraph(&text(50_000)));
    assert_eq!(ada_client.expect_ack().await, 2, "the seed is seq 1");
    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;
}

#[tokio::test(start_paused = true)]
async fn one_org_at_its_share_is_refused_while_another_org_still_joins() {
    let h = Harness::with_config(CollabConfig {
        byte_cap: 1_000_000,
        org_share_percent: 50,
        ..generous()
    });
    // A room costs about 300 KB (37 KB of document, counted eight times). One organization may
    // hold 500 KB, so its second room is refused; the other organization's room still joins.
    h.store.seed(Peer::new(1).paragraph(&text(37_000)));
    let org_one = h.org;
    let org_two = Uuid::now_v7();
    let first_asset = h.asset;
    let second_asset = h.new_asset();
    let third_asset = h.new_asset();
    let ada = h.member_on(first_asset, org_one, DocRole::Editor, "Ada");
    let bob = h.member_on(second_asset, org_one, DocRole::Editor, "Bob");
    let grace = h.member_on(third_asset, org_two, DocRole::Editor, "Grace");
    let mut ada_client = h.open_on(&ada, first_asset);
    ada_client.expect_sync().await;
    let mut bob_client = h.open_on(&bob, second_asset);
    bob_client.expect_close(1013).await;
    let mut grace_client = h.open_on(&grace, third_asset);
    grace_client.expect_sync().await;
}

#[tokio::test(start_paused = true)]
async fn room_loads_run_four_at_a_time() {
    let h = Harness::with_config(generous());
    h.store.hold_loads();
    let assets: Vec<Uuid> = (0..5).map(|_| h.new_asset()).collect();
    let mut clients = Vec::new();
    for asset in &assets {
        let session = h.member_on(*asset, h.org, DocRole::Editor, "Ada");
        clients.push(h.open_on(&session, *asset));
    }
    h.settle().await;
    assert_eq!(h.store.loads(), 4, "a fifth load waits for a permit");
    h.store.release_loads();
    // The syncs first: a permit also covers the build on the blocking pool, which `settle`
    // does not wait for.
    for client in &mut clients {
        client.expect_sync().await;
    }
    assert_eq!(h.store.loads(), 5);
}
