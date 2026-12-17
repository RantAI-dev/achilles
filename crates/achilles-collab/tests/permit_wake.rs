#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A socket that has used its 32 in-flight permits stops reading — and wakes again when a
//! permit comes back, instead of sleeping until the next ping (W4-3, second review).

mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use serde_json::json;
use support::{Client, GENERATION, Harness, Next, Peer};
use uuid::Uuid;

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn a_socket_out_of_permits_resumes_reading_when_one_frees() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let carol = h.member(DocRole::Editor, "Carol");
    let mut ada_client = joined(&h, &ada).await;
    let carol_client = joined(&h, &carol).await;

    // Carol's update stalls the room in its blob check, holding the actor.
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
    h.settle().await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("after"));
    h.settle().await;

    h.handler.release_blob_checks();
    // Carol's update is seq 1; Ada's ack (seq 2) must come well before the 25 s ping: after
    // a 4 s advance the ack is already there, with no ping ahead of it.
    tokio::time::advance(Duration::from_secs(4)).await;
    h.settle().await;
    loop {
        match ada_client.next_raw(Duration::from_millis(200)).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Ack { generation, seq } => {
                        assert_eq!((generation, seq), (GENERATION, 2));
                        break;
                    }
                    ServerFrame::Update { .. } => {}
                    other => panic!("unexpected frame before the ack: {other:?}"),
                }
            }
            other => panic!("expected the ack before any ping, got {other:?}"),
        }
    }
}
