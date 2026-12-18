#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A room close that lands after the socket took a frame and before it wrote it still puts
//! the ERROR frame before `Close(4403)` (W4-3, third review): the write sees the room closed,
//! and the close is drained instead of the taken frame written or the ERROR frame lost. The
//! pause gate sits after `next()`, so this pins `write_raced`'s room-closed check and the
//! drain; it does not pin that `next()` reads closed and frame under one lock, which only a
//! park between those two reads could show.

mod support;

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::test_support::PauseGate;
use achilles_collab::transport::DocOutbound;
use support::{Client, GENERATION, Harness, Next, Peer, WAIT};
use tokio::sync::oneshot;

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
async fn a_room_close_between_the_take_and_the_write_puts_error_before_close() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;

    // Her next frame (the ACK of her update) is taken from her outbox and the socket is
    // held there, between the take and the write.
    let gate = PauseGate::new();
    h.manager.install_serve_pause(Arc::clone(&gate));
    gate.arm();
    ada_client.update(GENERATION, Peer::new(1).paragraph("held"));
    tokio::time::timeout(WAIT, gate.wait_reached())
        .await
        .expect("the pause gate was never reached");

    // The room closes her 4403 in that window: the recheck answers only once the close is
    // queued, so the release below provably happens after it.
    h.access.revoke(h.asset, ada.user_id);
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let manager = Arc::clone(&h.manager);
    let asset = h.asset;
    let user = ada.user_id;
    tokio::spawn(async move {
        manager
            .recheck(RecheckScope::AssetUser {
                asset_id: asset,
                user_id: user,
            })
            .await;
        let _ = done_tx.send(());
    });
    let _ = done_rx.await;
    gate.release();

    // The frame taken ahead of the close is not written; the close's ERROR frame is.
    assert_eq!(
        kinds_until_close(&mut ada_client).await,
        ["Error", "Close(4403)"],
        "the ERROR frame of the room close comes before Close(4403)"
    );
}
