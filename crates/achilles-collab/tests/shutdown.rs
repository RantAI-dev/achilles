#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 11: dirty rooms and shutdown. A room is dirty once it appends. At shutdown the dirty
//! rooms are drained and checkpointed before the others, and `shutdown()` returns only when
//! every checkpoint it started has finished (or the wait since the call started has passed).

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{Call, Client, GENERATION, Harness, Peer};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &achilles_auth::SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// Where in the recorded store calls the checkpoint of `asset` sits.
fn checkpoint_at(h: &Harness, asset: uuid::Uuid) -> usize {
    h.store
        .calls()
        .iter()
        .position(|call| matches!(call, Call::Checkpoint { asset_id } if *asset_id == asset))
        .expect("the room checkpointed")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shutdown_waits_for_its_checkpoints_and_runs_dirty_rooms_first() {
    for round in 0..200 {
        let config = CollabConfig {
            shutdown_checkpoint_wait: Duration::from_secs(5),
            ..CollabConfig::default()
        };
        let h = Harness::with_config(config);
        h.store.hold_checkpoints();
        let dirty_asset = h.asset;
        let clean_asset = h.new_asset();
        let ada = h.member(DocRole::Editor, "Ada");
        let bob = h.member_on(clean_asset, h.org, DocRole::Editor, "Bob");
        let mut ada_client = joined(&h, &ada).await;
        let mut bob_client = h.open_on(&bob, clean_asset);
        bob_client.expect_sync().await;
        ada_client.update(GENERATION, Peer::new(1).paragraph("dirty"));
        assert_eq!(ada_client.expect_ack().await, 1);
        let manager = Arc::clone(&h.manager);
        let shutting_down = tokio::spawn(async move { manager.shutdown().await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !shutting_down.is_finished(),
            "round {round}: shutdown returned before its checkpoints finished"
        );
        h.store.release_checkpoints();
        tokio::time::timeout(Duration::from_secs(5), shutting_down)
            .await
            .expect("shutdown finishes once the checkpoints do")
            .expect("the shutdown task");
        assert_eq!(h.store.checkpoints(), 2, "round {round}");
        assert!(
            checkpoint_at(&h, dirty_asset) < checkpoint_at(&h, clean_asset),
            "round {round}: the dirty room checkpointed first"
        );
    }
}
