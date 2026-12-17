#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A join whose large SYNC was encoded on the blocking pool checks the access epoch again
//! after the encode, before anything is queued (W4-3, second review): a recheck that ran
//! during the encode makes the join stale, and the socket checks access afresh.

mod support;

use std::sync::Arc;

use achilles_collab::access::DocRole;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use support::{Client, Harness, Next, Peer, WAIT};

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
    let h = Harness::new();
    // Above the 256 KiB blocking threshold, so the join SYNC is encoded on the blocking pool.
    h.store.seed(Peer::new(1).paragraph(&"x".repeat(6_000_000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);

    // Her access check has run; the join is on its way into the room's encode.
    for _ in 0..10_000 {
        if h.access.checks_entered() >= 1 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(h.access.checks_entered(), 1);

    // A recheck bumps the epoch while the encode runs; the grant goes away in the same window.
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
        kinds_until_close(&mut client).await,
        ["Error", "Close(4403)"]
    );
}
