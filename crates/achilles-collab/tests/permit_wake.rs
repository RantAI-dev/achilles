#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A socket that has used its 32 in-flight permits stops reading — and wakes again when a
//! permit comes back, instead of sleeping until the next ping (W4-3, second review). The
//! stalled update fails its blob check, so the room sends Ada nothing on the way: only a
//! freed permit can wake her socket.

mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use achilles_crdt::BlobCheckError;
use serde_json::json;
use support::{Client, GENERATION, Harness, Next, Peer};
use uuid::Uuid;

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// Gives every ready task its turns without moving the paused clock.
async fn turns() {
    for _ in 0..200 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_socket_out_of_permits_resumes_reading_when_one_frees() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let carol = h.member(DocRole::Editor, "Carol");
    let mut ada_client = joined(&h, &ada).await;
    let mut carol_client = joined(&h, &carol).await;

    // Carol's update stalls the room in its blob check, holding the actor; the check will
    // refuse it, so the room rebuilds and broadcasts nothing to Ada.
    h.handler.set_blob_result(Err(BlobCheckError::NotInOrg));
    h.handler.hold_blob_checks();
    let blob = Uuid::now_v7();
    carol_client.update(GENERATION, Peer::new(3).paragraph_referencing(blob));
    for _ in 0..10_000 {
        if h.handler.blob_checks() == 1 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(
        h.handler.blob_checks(),
        1,
        "the room is stalled in the blob check"
    );

    // Ada spends all 32 of her in-flight permits on awareness frames, then queues an update
    // her socket can no longer read.
    for index in 0..32 {
        ada_client.awareness(&json!({ "n": index }));
    }
    turns().await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("after"));
    turns().await;

    // The blob check refuses Carol: she is closed, the room rebuilds (broadcasting nothing),
    // then works through Ada's awareness queue, freeing her permits one by one.
    h.handler.release_blob_checks();
    turns().await;

    // Her ack (seq 1: Carol's update was never stored) must arrive within a few seconds of
    // paused time, before the 25 s ping — only a freed permit can have woken her socket.
    for _ in 0..25 {
        match ada_client.next_raw(Duration::from_millis(200)).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Ack { generation, seq } => {
                        assert_eq!((generation, seq), (GENERATION, 1));
                        carol_client.expect_close(4400).await;
                        return;
                    }
                    other => panic!("unexpected frame before the ack: {other:?}"),
                }
            }
            other => panic!("expected the ack before any ping, got {other:?}"),
        }
    }
    panic!("no ack within 5 s of released permits");
}
