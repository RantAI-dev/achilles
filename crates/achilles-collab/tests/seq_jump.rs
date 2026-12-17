#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 13: a sequence jump. An append that times out in the room but commits in the store leaves
//! a row the room does not have. The next successful append acknowledges with the jumped
//! sequence, then the room rebuilds and sends every member the difference, so the late update
//! and the new one reach everyone, members now and joiners later.

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::store::RoomStore;
use achilles_collab::transport::BoxFuture;
use achilles_crdt::{CrdtError, UpdateAck};
use support::{Client, FakeStore, GENERATION, Harness, Peer, TestHandler};
use uuid::Uuid;

/// The first append commits in the background after `delay`, however long its caller waits: the
/// room times out and rebuilds, then the commit lands behind its back.
struct LateCommitStore {
    inner: Arc<FakeStore>,
    delay: Duration,
    fired: AtomicBool,
}

impl RoomStore for LateCommitStore {
    fn load_state<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
    ) -> BoxFuture<'a, Result<achilles_crdt::DocState, CrdtError>> {
        self.inner.load_state(org_id, asset_id)
    }

    fn checkpoint(
        &self,
        asset_id: Uuid,
    ) -> BoxFuture<'_, Result<achilles_crdt::CompactOutcome, CrdtError>> {
        self.inner.checkpoint(asset_id)
    }

    fn append_updates<'a>(
        &'a self,
        org_id: Uuid,
        asset_id: Uuid,
        generation: i64,
        updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
        if self.fired.swap(true, Ordering::SeqCst) {
            return self
                .inner
                .append_updates(org_id, asset_id, generation, updates);
        }
        let inner = Arc::clone(&self.inner);
        let owned: Vec<Vec<u8>> = updates.iter().map(|update| update.to_vec()).collect();
        let delay = self.delay;
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let refs: Vec<&[u8]> = owned.iter().map(|update| update.as_slice()).collect();
            let _ = inner
                .append_updates(org_id, asset_id, generation, &refs)
                .await;
        });
        Box::pin(std::future::pending())
    }
}

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn a_late_commit_reaches_every_member_and_every_later_joiner() {
    let config = CollabConfig {
        store_timeout: Duration::from_millis(200),
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    };
    let fake = Arc::new(FakeStore::new());
    let late = Arc::new(LateCommitStore {
        inner: Arc::clone(&fake),
        delay: Duration::from_millis(500),
        fired: AtomicBool::new(false),
    });
    let h = Harness::with_parts_and_store(
        config,
        TestHandler::new(),
        Arc::clone(&fake),
        late as Arc<dyn RoomStore>,
    );
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let late_update = Peer::new(1).paragraph("late");
    ada_client.update(GENERATION, late_update.clone());
    ada_client.expect_close(1013).await;
    // The room timed out at 200 ms and rebuilt without the update; at 500 ms it commits anyway.
    tokio::time::advance(Duration::from_millis(600)).await;
    h.settle().await;
    assert_eq!(fake.committed().len(), 1, "the late commit landed");
    // Bob writes his own block without the late one: it integrates on the room's (still
    // empty) document and its append jumps the sequence the late commit took.
    let bob_peer = Peer::new(3);
    bob_client.update(GENERATION, bob_peer.paragraph("second"));
    assert_eq!(
        bob_client.expect_ack().await,
        2,
        "the ack carries the jumped sequence"
    );
    let resent = bob_client.expect_update().await;
    bob_peer.apply(&resent);
    let mut bob_texts = bob_peer.texts();
    bob_texts.sort();
    assert_eq!(
        bob_texts,
        vec!["late".to_owned(), "second".to_owned()],
        "the rebuild sent Bob what his update jumped over"
    );
    let carol = h.member(DocRole::Editor, "Carol");
    let mut carol_client = h.open(&carol);
    let synced = carol_client.expect_sync().await;
    let carol_peer = Peer::new(4);
    carol_peer.apply(&synced.diff);
    let mut carol_texts = carol_peer.texts();
    carol_texts.sort();
    assert_eq!(
        carol_texts,
        vec!["late".to_owned(), "second".to_owned()],
        "a later joiner has both updates"
    );
}
