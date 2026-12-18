#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! PostgreSQL acceptance test of one room on the real `CrdtStore` and the Docs handler (W4-3 PR B,
//! plan item 16). Needs `--features pg-tests` and TEST_DATABASE_URL. Written before the build; do
//! not edit to make a test pass.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
mod support;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use achilles_collab::access::{AccessCheck, DocRole};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::store::RoomStore;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{CrdtAssetHandler, CrdtStore};
use achilles_docs::DocsHandler;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::SessionCheck;
use achilles_realtime::registry::{RegistrySettings, SocketRegistry};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use pg::TestDb;
use sqlx::PgPool;
use support::{FakeAccess, FakeSessions, GENERATION, Peer, new_session, open_socket};
use uuid::Uuid;

/// An organization with a fresh id.
async fn seed_org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Room Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// An invited member of `org`, who owns the asset.
async fn seed_owner(pool: &PgPool, org: Uuid) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, status) VALUES ($1, 'Room Owner', 'invited')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    user
}

/// A Docs asset of `org`, owned by `owner`.
async fn seed_doc(pool: &PgPool, org: Uuid, owner: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'doc', 'Room asset', $3)",
    )
    .bind(id)
    .bind(org)
    .bind(owner)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// The head of `asset` at generation 1, with no update and no snapshot.
async fn seed_head(pool: &PgPool, org: Uuid, asset: Uuid) {
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
         current_snapshot_id, pending_since) VALUES ($1, $2, $3, 1, 0, 0, NULL, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .execute(pool)
    .await
    .unwrap();
}

/// The kind of the snapshot the head points at, or `None` while it has none.
async fn head_snapshot_kind(pool: &PgPool, asset: Uuid) -> Option<String> {
    sqlx::query_scalar::<_, String>(
        "SELECT s.kind FROM crdt_heads h JOIN crdt_snapshots s ON s.id = h.current_snapshot_id \
         WHERE h.asset_id = $1",
    )
    .bind(asset)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// Waits, in real time, until the head points at a checkpoint. The room checkpoints off the test's
/// task, so the test polls the head rather than assuming when the checkpoint lands.
async fn wait_for_checkpoint(pool: &PgPool, asset: Uuid) -> Option<String> {
    for _ in 0..200 {
        if let Some(kind) = head_snapshot_kind(pool, asset).await
            && kind == "checkpoint"
        {
            return Some(kind);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    head_snapshot_kind(pool, asset).await
}

#[tokio::test]
async fn two_members_edit_both_leave_and_the_head_ends_as_a_checkpoint_holding_both_edits() {
    let db = TestDb::new().await;
    let org = seed_org(&db.pool).await;
    let owner = seed_owner(&db.pool, org).await;
    let asset = seed_doc(&db.pool, org, owner).await;
    seed_head(&db.pool, org, asset).await;

    let docs = Arc::new(DocsHandler::new(db.pool.clone()));
    let store = Arc::new(CrdtStore::new(db.pool.clone()).with_extractor(docs.clone()));
    let handlers: HashMap<AssetKind, Arc<dyn CrdtAssetHandler>> =
        HashMap::from([(AssetKind::Doc, docs as Arc<dyn CrdtAssetHandler>)]);
    let access = Arc::new(FakeAccess::default());
    let sessions = Arc::new(FakeSessions::default());
    let config = CollabConfig {
        join_grace: Duration::ZERO,
        ..CollabConfig::default()
    };
    let manager = RoomManager::new(
        config,
        store.clone(),
        access.clone() as Arc<dyn AccessCheck>,
        handlers,
    );
    let registry = SocketRegistry::new(
        RegistrySettings::default(),
        sessions.clone() as Arc<dyn SessionCheck>,
    );
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));

    let ada = new_session(org);
    sessions.add(&ada);
    access.grant(asset, &ada, DocRole::Editor, "Ada");
    let bob = new_session(org);
    sessions.add(&bob);
    access.grant(asset, &bob, DocRole::Editor, "Bob");

    let mut ada_client = open_socket(&manager, &registry, &tickets, &ada, asset);
    ada_client.expect_sync().await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("one"));
    assert_eq!(
        ada_client.expect_ack().await,
        1,
        "the first update is seq 1"
    );

    let mut bob_client = open_socket(&manager, &registry, &tickets, &bob, asset);
    let synced = bob_client.expect_sync().await;
    let bob_peer = Peer::new(2);
    bob_peer.apply(&synced.diff);
    assert_eq!(bob_peer.texts(), vec!["one".to_owned()]);
    bob_client.update(GENERATION, bob_peer.paragraph("two"));
    assert_eq!(bob_client.expect_ack().await, 2);
    ada_client.expect_update().await;

    ada_client.hang_up();
    bob_client.hang_up();
    let kind = wait_for_checkpoint(&db.pool, asset).await;
    assert_eq!(
        kind.as_deref(),
        Some("checkpoint"),
        "the head ends as a checkpoint"
    );

    let state = RoomStore::load_state(store.as_ref(), org, asset)
        .await
        .expect("the head loads");
    let doc = Peer::new(9);
    doc.apply(&state.snapshot.expect("the checkpoint holds a snapshot"));
    for update in &state.updates {
        doc.apply(&update.payload);
    }
    assert_eq!(
        doc.texts(),
        vec!["one".to_owned(), "two".to_owned()],
        "the checkpoint holds both edits"
    );
    db.finish().await;
}
