#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A join whose large SYNC is encoded on the blocking pool checks the access epoch again
//! after the encode, before anything is queued (W4-3, second review): a recheck bump
//! during the encode makes the join stale, and the socket checks access afresh — here
//! Carol's broadcast reaching Bob proves the actor has started Ada's encode, so the bump
//! provably lands inside it.

mod support;

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use support::{Client, GENERATION, Harness, Next, Peer, WAIT};
use uuid::Uuid;

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// The kinds of the frames a socket sends until its close, the close last.
async fn kinds_until_close(client: &mut Client) -> Vec<String> {
    let mut kinds = Vec::new();
    loop {
        match client.next_raw(WAIT).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                let frame = decode_server_frame(&bytes).expect("a valid server frame");
                kinds.push(
                    match frame {
                        ServerFrame::Sync { .. } => "Sync",
                        ServerFrame::Update { .. } => "Update",
                        ServerFrame::Ack { .. } => "Ack",
                        ServerFrame::Awareness { .. } => "Awareness",
                        ServerFrame::Error { .. } => "Error",
                    }
                    .to_owned(),
                );
            }
            Next::Message(DocOutbound::Close { code, .. }) => {
                kinds.push(format!("Close({code})"));
                return kinds;
            }
            Next::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
            Next::Silent => panic!("no close within {WAIT:?}; kinds so far {kinds:?}"),
            Next::Gone => panic!("the socket ended without its close; kinds so far {kinds:?}"),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_recheck_during_the_join_encode_makes_the_join_stale() {
    let config = CollabConfig {
        outbound_queue_bytes: 16 * 1024 * 1024,
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    // Above the 256 KiB blocking threshold by far, so the join SYNC encode takes real time.
    h.store.seed(Peer::new(1).paragraph(&"x".repeat(8_000_000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let carol = h.member(DocRole::Editor, "Carol");
    let mut bob_client = joined(&h, &bob).await;
    let mut carol_client = joined(&h, &carol).await;

    // Carol's update holds the actor in its blob check; Ada's join queues behind it.
    h.handler.hold_blob_checks();
    carol_client.update(
        GENERATION,
        Peer::new(3).paragraph_referencing(Uuid::now_v7()),
    );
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
    let mut ada_client = h.open(&ada);
    h.settle().await;

    // Release: the actor commits Carol's update, then starts Ada's blocking encode and
    // parks on it. Bob's copy of Carol's broadcast can only be written after that park,
    // so receiving it proves the join-start epoch check has already passed.
    h.handler.release_blob_checks();
    loop {
        match bob_client.next_raw(WAIT).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Update { .. } => break,
                    other => panic!("unexpected frame before Carol's broadcast: {other:?}"),
                }
            }
            other => panic!("expected Carol's broadcast, got {other:?}"),
        }
    }

    // Inside the encode window now: bump the epoch with a recheck and revoke Ada's grant.
    let manager = Arc::clone(&h.manager);
    let asset = h.asset;
    tokio::spawn(async move {
        manager
            .recheck(RecheckScope::Asset { asset_id: asset })
            .await;
    });
    h.access.revoke(h.asset, ada.user_id);

    // No SYNC was ever queued for her: the stale join checks access again and is refused.
    assert_eq!(
        kinds_until_close(&mut ada_client).await,
        ["Error", "Close(4403)"]
    );
}
