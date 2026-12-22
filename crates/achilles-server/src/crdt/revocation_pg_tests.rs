//! PostgreSQL tests of the revocation tailer: the out-of-order commit frontier, the boot
//! watermark and paging, against a fresh migrated database. Needs `--features pg-tests`
//! and `TEST_DATABASE_URL`; included by `revocation.rs` as its `pg_tests` module.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use achilles_auth::{OrgRole, SessionContext};
use achilles_collab::RecheckScope;
use achilles_collab::access::{AccessCheck, AccessError, DocRole, DocumentAccess};
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RoomManager;
use achilles_collab::protocol::{
    ClientFrame, ServerFrame, decode_server_frame, encode_client_frame,
};
use achilles_collab::revocation::{PagePlan, RevocationProgress};
use achilles_collab::socket::run_document_socket;
use achilles_collab::store::RoomStore;
use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, Changes, CompactOutcome, CompactionExtractor, CrdtAssetHandler, CrdtError,
    DocState, ExtractError, ExtractedContent, HandlerLimits, HandlerViolation, RootKind, UpdateAck,
    WireUpdate,
};
use achilles_realtime::BoxFuture as RealtimeBoxFuture;
use achilles_realtime::gateway::{SessionCheck, SessionCheckError};
use serde_json::json;
use sqlx::PgPool;
use tokio::sync::mpsc;
use uuid::Uuid;

#[path = "../../../achilles-perm/tests/support/pg.rs"]
mod pg;

use super::*;
use pg::TestDb;

struct StubStore;

impl RoomStore for StubStore {
    fn load_state(
        &self,
        _org_id: Uuid,
        _asset_id: Uuid,
    ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
        Box::pin(async { Err(CrdtError::AssetNotFound) })
    }

    fn append_updates<'a>(
        &'a self,
        _org_id: Uuid,
        _asset_id: Uuid,
        _expected_generation: i64,
        _updates: &'a [&'a [u8]],
    ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
        Box::pin(async { Err(CrdtError::AssetNotFound) })
    }

    fn checkpoint(&self, _asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
        Box::pin(async { Err(CrdtError::AssetNotFound) })
    }
}

struct StubAccess;

impl AccessCheck for StubAccess {
    fn document<'a>(
        &'a self,
        _session: &achilles_auth::SessionContext,
        _asset_id: Uuid,
    ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
        Box::pin(async { Ok(None) })
    }
}

fn manager() -> Arc<RoomManager> {
    RoomManager::new(
        CollabConfig::default(),
        Arc::new(StubStore),
        Arc::new(StubAccess),
        HashMap::new(),
    )
}

fn revoked_payload(
    org: Uuid,
    subject_kind: &str,
    object_type: &str,
    object_id: Uuid,
    subject_id: Uuid,
) -> Value {
    json!({
        "orgId": org.to_string(),
        "subjectKind": subject_kind,
        "objectType": object_type,
        "objectId": object_id.to_string(),
        "subjectId": subject_id.to_string(),
        "relation": "viewer",
        "tupleId": Uuid::now_v7().to_string(),
    })
}

async fn insert_revoked(exec: &mut sqlx::PgConnection, org: Uuid, payload: Value) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, delivery_mode, payload) \
         VALUES ($1, $2, 'permission.revoked', 'permission_tuple', $3, 'consumer_only', $4)",
    )
    .bind(id)
    .bind(org)
    .bind(Uuid::now_v7())
    .bind(payload)
    .execute(exec)
    .await
    .unwrap();
    id
}

async fn tx_id_of(pool: &PgPool, id: Uuid) -> u64 {
    let text: String = sqlx::query_scalar("SELECT tx_id::text FROM outbox_events WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
    text.parse().unwrap()
}

async fn frontier_of(pool: &PgPool) -> u64 {
    let text: String = sqlx::query_scalar("SELECT pg_snapshot_xmin(pg_current_snapshot())::text")
        .fetch_one(pool)
        .await
        .unwrap();
    text.parse().unwrap()
}

/// Reads and folds one page from `page_cursor`, exactly as one `poll_once` page does.
async fn drive_page(
    pool: &PgPool,
    progress: &mut RevocationProgress,
    page_cursor: (u64, Uuid),
    first_page: bool,
) -> (PagePlan, bool) {
    let (frontier, raw_rows) = fetch_page(pool, page_cursor).await.unwrap();
    let full = i64::try_from(raw_rows.len()).unwrap() >= PAGE_ROWS;
    let mut rows = Vec::with_capacity(raw_rows.len());
    for raw in raw_rows {
        rows.push(map_row(raw).unwrap());
    }
    let plan = progress.apply_page(&rows, frontier, page_cursor, first_page && !full);
    (plan, full)
}

/// Drives pages exactly as `poll_once` does (full page, then the next at once) and
/// returns every scope the drain acted on, in order.
async fn drive_poll(pool: &PgPool, progress: &mut RevocationProgress) -> Vec<RecheckScope> {
    let mut page_cursor = progress.cursor();
    let mut first_page = true;
    let mut acted = Vec::new();
    loop {
        let (plan, full) = drive_page(pool, progress, page_cursor, first_page).await;
        acted.extend(plan.scopes);
        if !full {
            return acted;
        }
        page_cursor = plan.last.expect("a full page has a last row");
        first_page = false;
    }
}

#[tokio::test]
async fn a_commit_between_pages_is_not_skipped_by_the_second_page() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    let (asset_a, who) = (Uuid::now_v7(), Uuid::now_v7());

    // A (lower tx_id) writes its row and stays open; B (higher) commits 600 rows.
    let mut tx_a = pool.begin().await.unwrap();
    let a_id = insert_revoked(
        &mut *tx_a,
        org,
        revoked_payload(org, "principal", "asset", asset_a, who),
    )
    .await;
    let mut tx_b = pool.begin().await.unwrap();
    let mut b_ids = Vec::new();
    for _ in 0..600 {
        let id = insert_revoked(
            &mut *tx_b,
            org,
            revoked_payload(org, "userset", "asset", Uuid::now_v7(), org),
        )
        .await;
        b_ids.push(id);
    }
    tx_b.commit().await.unwrap();
    let a_tx_text: String =
        sqlx::query_scalar("SELECT tx_id::text FROM outbox_events WHERE id = $1")
            .bind(a_id)
            .fetch_one(&mut *tx_a)
            .await
            .unwrap();
    let a_tx: u64 = a_tx_text.parse().unwrap();
    let b_tx = tx_id_of(&pool, b_ids[0]).await;
    assert!(a_tx < b_tx, "test setup needs A below B: {a_tx} !< {b_tx}");
    let mut progress = RevocationProgress::boot(frontier_of(&pool).await);

    // Page 1 under the open A: 500 of B's rows act, the cursor cannot pass A.
    let start1 = progress.cursor();
    let (plan1, full1) = drive_page(&pool, &mut progress, start1, true).await;
    assert!(full1, "600 committed rows fill the first page");
    assert_eq!(
        plan1.scopes.len(),
        500,
        "page 1 acted on B's first 500 rows"
    );
    assert!(
        progress.cursor().0 < a_tx,
        "the cursor stays below the open A: {:?} vs {a_tx}",
        progress.cursor()
    );

    // A commits between the pages; page 2 starts after B's 500th row.
    tx_a.commit().await.unwrap();
    let start2 = plan1.last.expect("a full page has a last row");
    let (plan2, full2) = drive_page(&pool, &mut progress, start2, false).await;
    assert!(!full2);
    assert_eq!(
        plan2.scopes.len(),
        100,
        "page 2 acted on B's remaining rows"
    );
    assert!(
        progress.cursor().0 < a_tx,
        "page 2 must not move the cursor past A's unread row: {:?} vs {a_tx}",
        progress.cursor()
    );

    // The next poll rereads from below A: A acts once, B never repeats.
    let acted = drive_poll(&pool, &mut progress).await;
    assert_eq!(
        acted,
        vec![RecheckScope::AssetUser {
            asset_id: asset_a,
            user_id: who
        }],
        "A's row survived to the next poll and B's rows were not repeated"
    );
    // Bounded wait for the cluster frontier to pass B (parallel tests can hold it).
    let last_b = (b_tx, b_ids[599]);
    let mut crossed = progress.cursor() >= last_b;
    for _ in 0..50 {
        if crossed {
            break;
        }
        let again = drive_poll(&pool, &mut progress).await;
        assert!(again.is_empty(), "nothing is acted on twice: {again:?}");
        crossed = progress.cursor() >= last_b;
        if crossed {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        crossed,
        "the cursor crossed both transactions once the frontier passed them: {:?} vs {last_b:?}",
        progress.cursor()
    );
    db.finish().await;
}

#[tokio::test]
async fn a_later_commit_is_acted_on_first_but_never_skips_the_earlier_open_one() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    let (asset_old, asset_a, asset_b, who) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );

    // Committed before boot: the boot watermark must leave it unacted.
    let mut plain = pool.acquire().await.unwrap();
    let old_id = insert_revoked(
        &mut plain,
        org,
        revoked_payload(org, "userset", "asset", asset_old, who),
    )
    .await;
    drop(plain);
    // Boot at old_tx + 1 directly: the cluster frontier can be held below old_tx by a
    // parallel test's open transaction, which would put the pre-boot row back in scope.
    let old_tx = tx_id_of(&pool, old_id).await;
    let mut progress = RevocationProgress::boot(old_tx + 1);

    // Transaction A (lower tx_id) writes its row and stays open; B (higher) commits.
    let mut tx_a = pool.begin().await.unwrap();
    let a_id = insert_revoked(
        &mut *tx_a,
        org,
        revoked_payload(org, "principal", "asset", asset_a, who),
    )
    .await;
    let mut tx_b = pool.begin().await.unwrap();
    let b_id = insert_revoked(
        &mut *tx_b,
        org,
        revoked_payload(org, "userset", "asset", asset_b, who),
    )
    .await;
    tx_b.commit().await.unwrap();
    // A's row is invisible outside its transaction, so its tx_id is read on tx_a itself.
    let a_tx_text: String =
        sqlx::query_scalar("SELECT tx_id::text FROM outbox_events WHERE id = $1")
            .bind(a_id)
            .fetch_one(&mut *tx_a)
            .await
            .unwrap();
    let (a_tx, b_tx) = (a_tx_text.parse().unwrap(), tx_id_of(&pool, b_id).await);
    assert!(a_tx < b_tx, "test setup needs A below B: {a_tx} !< {b_tx}");

    let first = drive_poll(&pool, &mut progress).await;
    assert_eq!(
        first,
        vec![RecheckScope::Asset { asset_id: asset_b }],
        "B acted on at once, the pre-boot row and invisible A not"
    );
    assert!(
        progress.cursor().0 < a_tx,
        "cursor stays below the open A: {:?} vs {a_tx}",
        progress.cursor()
    );

    let held = drive_poll(&pool, &mut progress).await;
    assert!(
        held.is_empty(),
        "B is remembered, not acted on twice: {held:?}"
    );
    assert!(progress.cursor().0 < a_tx);

    tx_a.commit().await.unwrap();
    let after = drive_poll(&pool, &mut progress).await;
    assert_eq!(
        after,
        vec![RecheckScope::AssetUser {
            asset_id: asset_a,
            user_id: who
        }],
        "A acted on once it commits; B not repeated"
    );
    // The frontier is cluster-wide: a parallel test's still-open transaction can hold
    // it below B for a while, so poll (bounded) until it passes and the cursor crosses.
    let mut crossed = progress.cursor() >= (b_tx, b_id);
    for _ in 0..50 {
        if crossed {
            break;
        }
        let again = drive_poll(&pool, &mut progress).await;
        assert!(again.is_empty(), "nothing is acted on twice: {again:?}");
        crossed = progress.cursor() >= (b_tx, b_id);
        if crossed {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        crossed,
        "the cursor crossed both rows once the frontier passed them: {:?} vs {:?}",
        progress.cursor(),
        (b_tx, b_id)
    );

    let idle = drive_poll(&pool, &mut progress).await;
    assert!(idle.is_empty());
    db.finish().await;
}

#[tokio::test]
async fn a_full_page_is_followed_by_the_next_page_at_once() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    let mut progress = RevocationProgress::boot(frontier_of(&pool).await);
    let mut plain = pool.acquire().await.unwrap();
    let mut assets = Vec::new();
    for _ in 0..501 {
        let asset = Uuid::now_v7();
        insert_revoked(
            &mut plain,
            org,
            revoked_payload(org, "userset", "asset", asset, org),
        )
        .await;
        assets.push(asset);
    }
    drop(plain);

    let acted = drive_poll(&pool, &mut progress).await;
    assert_eq!(acted.len(), 501, "one drain, both pages");
    assert_eq!(
        acted[0],
        RecheckScope::Asset {
            asset_id: assets[0]
        }
    );
    assert_eq!(
        acted[500],
        RecheckScope::Asset {
            asset_id: assets[500]
        }
    );

    let again = drive_poll(&pool, &mut progress).await;
    assert!(
        again.is_empty(),
        "nothing is acted on twice: {} scopes",
        again.len()
    );
    db.finish().await;
}

#[tokio::test]
async fn a_page_orders_tx_ids_by_value_not_by_text() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    let (asset_low, asset_high) = (Uuid::now_v7(), Uuid::now_v7());
    let mut progress = RevocationProgress::boot(frontier_of(&pool).await);
    let mut plain = pool.acquire().await.unwrap();
    for (tx_text, asset) in [("9999999", asset_low), ("10000000", asset_high)] {
        sqlx::query(
            "INSERT INTO outbox_events \
             (id, org_id, event_type, aggregate_type, aggregate_id, delivery_mode, payload, tx_id) \
             VALUES ($1, $2, 'permission.revoked', 'permission_tuple', $3, 'consumer_only', $4, $5::text::xid8)",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(Uuid::now_v7())
        .bind(revoked_payload(org, "userset", "asset", asset, org))
        .bind(tx_text)
        .execute(&mut *plain)
        .await
        .unwrap();
    }
    drop(plain);

    let acted = drive_poll(&pool, &mut progress).await;
    assert_eq!(
        acted,
        vec![
            RecheckScope::Asset {
                asset_id: asset_low
            },
            RecheckScope::Asset {
                asset_id: asset_high
            },
        ],
        "9999999 precedes 10000000 by xid8 value; as text it would not"
    );
    db.finish().await;
}

#[tokio::test]
async fn poll_once_drains_pages_and_moves_the_cursor_to_the_last_row() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    let progress = RevocationProgress::boot(frontier_of(&pool).await);
    let mut last_id = Uuid::nil();
    let mut plain = pool.acquire().await.unwrap();
    for _ in 0..501 {
        last_id = insert_revoked(
            &mut plain,
            org,
            revoked_payload(org, "userset", "asset", Uuid::now_v7(), org),
        )
        .await;
    }
    drop(plain);
    let last_tx = tx_id_of(&pool, last_id).await;
    // Another test's open transaction, a database drop included, holds the cluster frontier below
    // these rows for a while. The cursor cannot pass them until it has moved on.
    for _ in 0..100 {
        if frontier_of(&pool).await > last_tx {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let (done, owed) = poll_once(pool.clone(), manager(), progress, Vec::new())
        .await
        .expect("poll_once drains both pages");
    assert!(
        owed.is_empty(),
        "with no rooms nothing stays owed: {owed:?}"
    );
    assert!(
        done.cursor() >= (last_tx, last_id),
        "cursor reached the last row: {:?} vs {:?}",
        done.cursor(),
        (last_tx, last_id)
    );

    let (again, owed) = poll_once(pool.clone(), manager(), done, Vec::new())
        .await
        .expect("an idle poll still succeeds");
    assert!(owed.is_empty(), "an idle poll owes nothing: {owed:?}");
    assert!(again.cursor().0 >= last_tx);
    db.finish().await;
}

/// The document-socket consumer reads `permission.revoked` rows whatever their delivery mode
/// or status: an `aggregate` row an older server marked `failed` still produces its recheck.
#[tokio::test]
async fn an_aggregate_row_marked_failed_still_rechecks_its_asset() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = Uuid::now_v7();
    let asset = Uuid::now_v7();
    let subject = Uuid::now_v7();
    let progress = RevocationProgress::boot(frontier_of(&pool).await);
    let mut tx = achilles_db::begin_request(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, delivery_mode, status, payload) \
         VALUES ($1, $2, 'permission.revoked', 'permission_tuple', $3, 'aggregate', 'failed', $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(Uuid::now_v7())
    .bind(revoked_payload(org, "principal", "asset", asset, subject))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let mut progress = progress;
    let acted = drive_poll(&pool, &mut progress).await;
    assert!(
        acted.contains(&RecheckScope::AssetUser {
            asset_id: asset,
            user_id: subject,
        }),
        "scopes: {acted:?}"
    );
    db.finish().await;
}

#[path = "revocation_boot_pg_tests.rs"]
mod boot;
