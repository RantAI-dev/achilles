#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A join whose large SYNC is encoded on the blocking pool checks the access epoch again
//! after the encode, before anything is queued (W4-3, second review): a recheck bump
//! during the encode makes the join stale, and the socket checks access afresh. The pause
//! gate holds the join at the encode on the test's word, so the bump provably lands inside
//! it on any machine, however fast the encode itself is.

mod support;

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::test_support::PauseGate;
use achilles_collab::transport::DocOutbound;
use support::{Client, Harness, Next, Peer, WAIT};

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

/// Gives every ready task its turns without moving the paused clock.
async fn turns() {
    for _ in 0..200 {
        tokio::task::yield_now().await;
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
    // Above the 256 KiB blocking threshold, so her join SYNC takes the blocking encode.
    h.store.seed(Peer::new(1).paragraph(&"x".repeat(400_000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let _bob_client = joined(&h, &bob).await;

    // Her join parks at the encode while the gate is armed.
    let gate = PauseGate::new();
    h.manager.install_join_pause(Arc::clone(&gate));
    gate.arm();
    let mut ada_client = h.open(&ada);
    tokio::time::timeout(WAIT, gate.wait_reached())
        .await
        .expect("the pause gate was never reached");

    // Inside the encode window now: bump the epoch with a recheck and revoke her grant.
    // The recheck's bump is its first step, so the settle below is all it needs to land it
    // while the actor is still parked at the gate.
    h.access.revoke(h.asset, ada.user_id);
    let manager = Arc::clone(&h.manager);
    let asset = h.asset;
    tokio::spawn(async move {
        manager
            .recheck(RecheckScope::Asset { asset_id: asset })
            .await;
    });
    turns().await;
    gate.release();

    // No SYNC was ever queued for her: the stale join checks access again and is refused.
    assert_eq!(
        kinds_until_close(&mut ada_client).await,
        ["Error", "Close(4403)"]
    );
}
