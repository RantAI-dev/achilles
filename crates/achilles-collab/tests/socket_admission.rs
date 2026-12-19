#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the document socket's admission: the auth frame, the ticket, the access
//! check, the per-user cap and the HELLO deadline (W4-3 PR B, plan item 9). Written before the
//! build; do not edit to make a test pass.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::Harness;

/// Lets the socket task start and register its timers before the clock moves.
const PAST: Duration = Duration::from_millis(1);

#[tokio::test(start_paused = true)]
async fn no_auth_frame_within_ten_seconds_closes_4408() {
    let h = Harness::new();
    let mut client = h.connect();
    h.settle().await;
    tokio::time::advance(CollabConfig::default().auth_timeout + PAST).await;
    client.expect_close(4408).await;
}

#[tokio::test(start_paused = true)]
async fn a_bad_ticket_closes_4401() {
    let h = Harness::new();
    let mut client = h.connect();
    client.auth("not-a-ticket");
    client.expect_close(4401).await;
}

#[tokio::test(start_paused = true)]
async fn a_ticket_for_another_asset_closes_4401() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let other = h.new_asset();
    let mut client = h.connect();
    client.auth(&h.ticket_for(&session, other));
    client.expect_close(4401).await;
}

#[tokio::test(start_paused = true)]
async fn a_ticket_redeems_once_and_a_second_socket_with_it_closes_4401() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let ticket = h.ticket_for(&session, h.asset);
    let mut first = h.connect();
    first.auth(&ticket);
    first.hello(support::GENERATION, support::EMPTY_STATE_VECTOR.to_vec());
    first.expect_sync().await;
    let mut second = h.connect();
    second.auth(&ticket);
    second.expect_close(4401).await;
}

#[tokio::test(start_paused = true)]
async fn a_member_with_no_access_to_the_asset_closes_4403() {
    let h = Harness::new();
    let stranger = h.account(h.org);
    let mut client = h.open(&stranger);
    client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn an_access_check_that_cannot_answer_closes_1013() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    h.access.set_unavailable(true);
    let mut client = h.open(&session);
    client.expect_close(1013).await;
}

#[tokio::test(start_paused = true)]
async fn the_thirty_third_document_socket_of_a_user_closes_4429() {
    let h = Harness::new();
    let session = h.member(DocRole::Viewer, "Ada");
    let mut held = Vec::new();
    for _ in 0..32 {
        let mut client = h.open(&session);
        client.expect_sync().await;
        held.push(client);
    }
    let mut thirty_third = h.open(&session);
    thirty_third.expect_close(4429).await;
}

#[tokio::test(start_paused = true)]
async fn a_closed_document_socket_frees_its_slot_for_a_reconnect() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut held = Vec::new();
    for _ in 0..32 {
        let mut client = h.open(&session);
        client.expect_sync().await;
        held.push(client);
    }
    let mut refused = h.open(&session);
    refused.expect_close(4429).await;
    held[0].hang_up();
    h.settle().await;
    let mut reconnected = h.open(&session);
    reconnected.expect_sync().await;
}

#[tokio::test(start_paused = true)]
async fn two_users_at_the_limit_do_not_affect_each_other() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut adas = Vec::new();
    for _ in 0..32 {
        let mut client = h.open(&ada);
        client.expect_sync().await;
        adas.push(client);
    }
    let mut bobs = Vec::new();
    for _ in 0..32 {
        let mut client = h.open(&bob);
        client.expect_sync().await;
        bobs.push(client);
    }
    // Bob still edits live while both sit at the limit.
    bobs[0].update(support::GENERATION, support::Peer::new(1).paragraph("bob"));
    assert_eq!(bobs[0].expect_ack().await, 1);
    // Ada's 33rd socket is refused without touching Bob's slots.
    let mut adas_extra = h.open(&ada);
    adas_extra.expect_close(4429).await;
    bobs[0].hang_up();
    h.settle().await;
    let mut bob_reconnected = h.open(&bob);
    bob_reconnected.expect_sync().await;
    let mut adas_extra = h.open(&ada);
    adas_extra.expect_close(4429).await;
}

#[tokio::test(start_paused = true)]
async fn no_hello_within_ten_seconds_closes_4408() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.connect();
    client.auth(&h.ticket_for(&session, h.asset));
    h.settle().await;
    tokio::time::advance(CollabConfig::default().hello_timeout + PAST).await;
    client.expect_close(4408).await;
}

#[tokio::test(start_paused = true)]
async fn a_socket_claimed_during_registry_shutdown_closes_1001() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.connect();
    let registry = Arc::clone(&h.registry);
    tokio::spawn(async move { registry.shutdown(Duration::from_secs(60)).await });
    h.settle().await;
    client.auth(&h.ticket_for(&session, h.asset));
    client.expect_close(1001).await;
}
