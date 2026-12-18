#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the frames a joined document socket exchanges: HELLO and SYNC, awareness,
//! the frame cap, the frame kinds and the rate budgets (W4-3 PR B, plan item 10). Written before the
//! build; do not edit to make a test pass.

mod support;

use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::protocol::TAG_UPDATE;
use achilles_collab::transport::DocOutbound;
use serde_json::{Value, json};
use support::{Client, EMPTY_STATE_VECTOR, GENERATION, Harness, Next, Peer};
use uuid::Uuid;

const ONE_MIB: usize = 1024 * 1024;
/// A quiet window longer than the awareness throttle, so one broadcast is over before it closes.
const QUIET: Duration = Duration::from_millis(150);

/// The `state` of every awareness frame the client reads until `quiet` passes with no frame.
async fn awareness_states(client: &mut Client, quiet: Duration) -> Vec<Value> {
    let mut states = Vec::new();
    loop {
        match client.next(quiet).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                let frame = achilles_collab::protocol::decode_server_frame(&bytes)
                    .expect("a valid server frame");
                let json = match frame {
                    achilles_collab::protocol::ServerFrame::Awareness { json } => json,
                    other => panic!("expected only AWARENESS frames, got {other:?}"),
                };
                let value: Value = serde_json::from_slice(&json).expect("awareness is JSON");
                states.push(value["state"].clone());
            }
            Next::Silent => return states,
            other => panic!("unexpected message {other:?}"),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn hello_with_a_generation_that_is_not_the_rooms_closes_4409() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.connect();
    client.auth(&h.ticket_for(&session, h.asset));
    client.hello(999, EMPTY_STATE_VECTOR.to_vec());
    client.expect_close(4409).await;
}

#[tokio::test(start_paused = true)]
async fn sync_carries_the_server_state_vector_and_the_diff_the_client_lacks() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let stored = Peer::new(1).paragraph("hello");
    h.store.seed(stored.clone());
    let mut client = h.open(&session);
    let sync = client.expect_sync().await;
    assert_eq!(sync.generation, GENERATION);
    assert_eq!(sync.role, DocRole::Editor);
    let server = Peer::new(2);
    server.apply(&stored);
    assert_eq!(sync.state_vector, server.state_vector());
    let joiner = Peer::new(3);
    joiner.apply(&sync.diff);
    assert_eq!(joiner.texts(), vec!["hello".to_owned()]);
}

#[tokio::test(start_paused = true)]
async fn the_sync_role_byte_says_viewer_commenter_or_editor() {
    let h = Harness::new();
    for (role, expected) in [
        (DocRole::Viewer, DocRole::Viewer),
        (DocRole::Commenter, DocRole::Commenter),
        (DocRole::Editor, DocRole::Editor),
    ] {
        let session = h.member(role, "Member");
        let mut client = h.open(&session);
        assert_eq!(client.expect_sync().await.role, expected);
    }
}

#[tokio::test(start_paused = true)]
async fn a_joiner_gets_one_awareness_frame_for_each_other_member_that_has_a_state() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let grace = h.member(DocRole::Editor, "Grace");
    let linus = h.member(DocRole::Editor, "Linus");
    let mut ada_client = h.open(&ada);
    ada_client.expect_sync().await;
    ada_client.awareness(&json!({ "cursor": 1 }));
    h.settle().await;
    let mut grace_client = h.open(&grace);
    grace_client.expect_sync().await;
    let mut linus_client = h.open(&linus);
    linus_client.expect_sync().await;
    let seen = linus_client.expect_awareness().await;
    assert_eq!(seen["displayName"], "Ada");
    assert_eq!(seen["state"], json!({ "cursor": 1 }));
    linus_client.expect_quiet(QUIET).await;
}

#[tokio::test(start_paused = true)]
async fn awareness_identity_is_the_session_and_a_client_claim_stays_inside_its_state() {
    let h = Harness::new();
    let ada = h.member(DocRole::Commenter, "Ada");
    let bob = h.member(DocRole::Viewer, "Bob");
    let mut ada_client = h.open(&ada);
    ada_client.expect_sync().await;
    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;
    let claimed = Uuid::now_v7();
    ada_client.awareness(&json!({
        "userId": claimed.to_string(),
        "displayName": "Mallory",
        "role": "editor",
        "cursor": 3,
    }));
    let seen = bob_client.expect_awareness().await;
    assert_eq!(seen["userId"], ada.user_id.to_string());
    assert_eq!(seen["displayName"], "Ada");
    assert_eq!(seen["role"], "commenter");
    assert_eq!(seen["state"]["userId"], claimed.to_string());
    assert_eq!(seen["state"]["displayName"], "Mallory");
    assert_eq!(seen["state"]["cursor"], 3);
}

#[tokio::test(start_paused = true)]
async fn an_awareness_payload_over_4096_bytes_closes_4400() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    client.expect_sync().await;
    client.awareness(&json!({ "pad": "x".repeat(4096) }));
    client.expect_close(4400).await;
}

#[tokio::test(start_paused = true)]
async fn a_binary_frame_of_1048577_bytes_closes_1009() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    client.expect_sync().await;
    client.send_bytes(vec![0x00; ONE_MIB + 1]);
    client.expect_close(1009).await;
}

#[tokio::test(start_paused = true)]
async fn a_binary_frame_of_exactly_1048576_bytes_passes_the_length_check() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    client.expect_sync().await;
    // A valid tag and generation, then bytes no Yjs update decodes: the frame is the largest that
    // passes the length check, and it fails at decoding (4400), not at the length check (1009).
    let mut frame = vec![TAG_UPDATE, 0x01];
    frame.resize(ONE_MIB, 0xFF);
    client.send_bytes(frame);
    client.expect_close(4400).await;
}

#[tokio::test(start_paused = true)]
async fn a_text_frame_after_auth_closes_4400() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    client.expect_sync().await;
    client.send_text("hello");
    client.expect_close(4400).await;
}

#[tokio::test(start_paused = true)]
async fn an_unknown_tag_closes_4400() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    client.expect_sync().await;
    client.send_bytes(vec![0x7F, 0x00]);
    client.expect_close(4400).await;
}

#[tokio::test(start_paused = true)]
async fn a_frame_budget_overrun_closes_4429() {
    let config = CollabConfig {
        frame_rate_per_sec: 1,
        frame_rate_burst: 3,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    for _ in 0..10 {
        client.awareness(&json!({ "cursor": 1 }));
    }
    client.expect_close(4429).await;
}

#[tokio::test(start_paused = true)]
async fn a_byte_budget_overrun_closes_4429() {
    let config = CollabConfig {
        byte_rate_per_sec: 1,
        byte_rate_burst: 300,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    for _ in 0..20 {
        client.awareness(&json!({ "pad": "x".repeat(40) }));
    }
    client.expect_close(4429).await;
}

#[tokio::test(start_paused = true)]
async fn awareness_is_broadcast_at_most_every_hundred_milliseconds_with_the_latest_state() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = h.open(&ada);
    ada_client.expect_sync().await;
    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;
    for n in 1..=3 {
        ada_client.awareness(&json!({ "n": n }));
    }
    let first = awareness_states(&mut bob_client, QUIET).await;
    assert_eq!(first.last(), Some(&json!({ "n": 3 })), "frames {first:?}");
    assert!(first.len() <= 2, "one broadcast per 100 ms, got {first:?}");
    assert!(
        !first.contains(&json!({ "n": 2 })),
        "a superseded state was sent: {first:?}"
    );
    for n in 4..=5 {
        ada_client.awareness(&json!({ "n": n }));
    }
    let second = awareness_states(&mut bob_client, QUIET).await;
    assert_eq!(second.last(), Some(&json!({ "n": 5 })), "frames {second:?}");
    assert!(
        !second.contains(&json!({ "n": 4 })),
        "a superseded state was sent: {second:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn an_empty_awareness_payload_clears_the_state_the_others_see() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = h.open(&ada);
    ada_client.expect_sync().await;
    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;
    ada_client.awareness(&json!({ "cursor": 1 }));
    assert_eq!(
        bob_client.expect_awareness().await["state"],
        json!({ "cursor": 1 })
    );
    tokio::time::advance(QUIET).await;
    ada_client.clear_awareness();
    assert!(bob_client.expect_awareness().await["state"].is_null());
}

#[tokio::test(start_paused = true)]
async fn a_member_that_leaves_is_announced_with_a_null_state() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = h.open(&ada);
    ada_client.expect_sync().await;
    let mut bob_client = h.open(&bob);
    bob_client.expect_sync().await;
    ada_client.awareness(&json!({ "cursor": 1 }));
    bob_client.expect_awareness().await;
    ada_client.hang_up();
    let left = bob_client.expect_awareness().await;
    assert!(left["state"].is_null());
    assert_eq!(left["userId"], ada.user_id.to_string());
}
