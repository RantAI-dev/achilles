#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A permanent Trash purge racing a CRDT compaction of the same document (W4-49).
//! Whichever commits first, afterwards no `crdt_*` row or pin of the document is
//! left and no storage counter is negative; `reserved_bytes` equals the sum of
//! the reservation rows still booked. The leftover reservation is a lease: once
//! expired, the product's own prune releases it, schedules `blob.reclaim`
//! exactly once, and running that job removes the blob row and its object.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobDeleteObjectHandler, BlobReclaimHandler,
    ObjectStore, StoreError, VerifiedObject,
};
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_crdt::test_support::MapBlobsExtractor;
use achilles_crdt::{CompactKind, CompactOutcome, CrdtPurgeHook, CrdtStore};
use achilles_db::jobs::{
    DueJob, JobContext, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::WorkspaceService;
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::{
    Contributors, PgBlobQuotaGuard, PgUploadReservationReleaser, prune_expired_committed,
};
use pg::TestDb;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;
use yrs::{Map, Transact};

const BLOB_SIZE: i64 = 4_096;
type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// An in-memory `ObjectStore` holding the one blob object these tests reclaim.
#[derive(Clone, Default)]
struct MemStore {
    objects: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl MemStore {
    fn put(&self, key: &str, bytes: &[u8]) {
        self.objects
            .lock()
            .unwrap()
            .insert(key.to_owned(), bytes.to_vec());
    }

    fn has(&self, key: &str) -> bool {
        self.objects.lock().unwrap().contains_key(key)
    }
}

impl ObjectStore for MemStore {
    fn head<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async move {
            Ok(self
                .objects
                .lock()
                .unwrap()
                .get(key)
                .map(|bytes| bytes.len() as u64))
        })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut objects = self.objects.lock().unwrap();
            match objects.get(from).cloned() {
                Some(bytes) => {
                    objects.insert(to.to_owned(), bytes);
                    Ok(())
                }
                None => Err(StoreError::Missing),
            }
        })
    }

    fn read_verified<'a>(
        &'a self,
        key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async move {
            let objects = self.objects.lock().unwrap();
            let bytes = objects.get(key).ok_or(StoreError::Missing)?;
            Ok(VerifiedObject {
                length: bytes.len() as u64,
                sha256: [0_u8; 32],
                prefix: bytes.clone(),
                content_type: None,
                content_disposition: None,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.objects.lock().unwrap().remove(key);
            Ok(())
        })
    }
}

async fn server_pool(db: &TestDb) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let options = PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db.db_name());
    PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(options)
        .await
        .unwrap()
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Race Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn member(pool: &PgPool, org_id: Uuid, role: OrgRole) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Race Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    let email = format!("{}@race.test", user.simple());
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(&email)
    .bind(achilles_auth::email::normalize(&email))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(user)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    let tuples = org_role_tuples(org_id, user, role).unwrap();
    if !tuples.is_empty() {
        let ctx = AuditContext {
            actor: Actor::system(),
            request_id: None,
        };
        let mut tx = pool.begin().await.unwrap();
        PgTupleWriter::write(&mut tx, OrgId::new(org_id).unwrap(), &ctx, &tuples)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    user
}

fn hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .with_purge_hook(Arc::new(CrdtPurgeHook))
        .build()
        .unwrap()
}

fn service(pool: PgPool) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    WorkspaceService::new(pool, perm, hooks())
}

fn store(pool: PgPool) -> CrdtStore {
    CrdtStore::new(pool)
        .with_extractor(Arc::new(MapBlobsExtractor::new(AssetKind::Doc)))
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
}

/// The one pending update of the document: a `blobs` map entry naming `blob` in the
/// reference form the test extractor reads.
fn blob_ref_update(blob: Uuid) -> Vec<u8> {
    let doc = yrs::Doc::new();
    let blobs = doc.get_or_insert_map("blobs");
    let mut txn = doc.transact_mut();
    blobs.insert(&mut txn, "picture", format!("blob:{blob}"));
    txn.encode_update_v1()
}

struct Case {
    org_id: Uuid,
    me: WorkspaceCaller,
    asset: Uuid,
    blob: Uuid,
    object_key: String,
}

/// A trashed `doc` asset holding one CRDT update that references a ready blob whose
/// upload reservation is still booked, as a compaction that pins it would release.
async fn setup(
    pool: &PgPool,
    svc: &WorkspaceService,
    store: &CrdtStore,
    objects: &MemStore,
) -> Case {
    let org_id = org(pool).await;
    let owner = member(pool, org_id, OrgRole::Owner).await;
    let me = WorkspaceCaller {
        user_id: owner,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let asset = svc
        .create_asset(
            &me,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Raced doc".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;

    let blob = Uuid::now_v7();
    let object_key = format!("blobs/{org_id}/{blob}");
    objects.put(&object_key, b"object-bytes");
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
         storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'ready', $5, \
         now() + interval '1 hour', now())",
    )
    .bind(blob)
    .bind(org_id)
    .bind(vec![0_u8; 32])
    .bind(BLOB_SIZE)
    .bind(&object_key)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE SET reserved_bytes = EXCLUDED.reserved_bytes",
    )
    .bind(org_id)
    .bind(BLOB_SIZE)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org_id)
    .bind(blob)
    .bind(BLOB_SIZE)
    .execute(pool)
    .await
    .unwrap();

    let update = blob_ref_update(blob);
    store
        .append_updates(org_id, asset, 1, &[update.as_slice()])
        .await
        .unwrap();

    svc.trash_asset(&me, asset).await.unwrap();
    Case {
        org_id,
        me,
        asset,
        blob,
        object_key,
    }
}

async fn count_rows(pool: &PgPool, sql: &'static str, asset: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Right after purge and compaction have both finished: no CRDT row or pin of
/// the document is left, no counter is negative, and `reserved_bytes` equals
/// the sum of the reservation rows still booked (the lease the prune releases).
async fn assert_before_prune(pool: &PgPool, case: &Case) -> i64 {
    for sql in [
        "SELECT count(*) FROM crdt_heads WHERE asset_id = $1",
        "SELECT count(*) FROM crdt_updates WHERE asset_id = $1",
        "SELECT count(*) FROM crdt_snapshots WHERE asset_id = $1",
        "SELECT count(*) FROM crdt_snapshot_payloads WHERE asset_id = $1",
        "SELECT count(*) FROM crdt_snapshot_blob_pins WHERE asset_id = $1",
    ] {
        assert_eq!(count_rows(pool, sql, case.asset).await, 0, "{sql}");
    }
    let pins: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(case.org_id)
    .bind(case.blob)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(pins, 0, "the blob is still pinned");
    let assets: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE org_id = $1 AND id = $2")
            .bind(case.org_id)
            .bind(case.asset)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(assets, 0, "the asset row is left");
    let booked: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM workspace_upload_reservations \
         WHERE org_id = $1",
    )
    .bind(case.org_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let (active, trashed, reserved): (i64, i64, i64) = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(case.org_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(active >= 0, "active_blob_bytes is negative: {active}");
    assert!(trashed >= 0, "trashed_blob_bytes is negative: {trashed}");
    assert!(reserved >= 0, "reserved_bytes is negative: {reserved}");
    assert_eq!(
        reserved, booked,
        "reserved_bytes must equal the booked reservations"
    );
    booked
}

/// Expires the leftover reservation, runs the product's prune, and runs the
/// scheduled reclaim job: afterwards no reservation row remains, reserved is
/// zero, exactly one reclaim was scheduled, and blob row and object are gone.
async fn expire_prune_and_reclaim(pool: &PgPool, case: &Case, objects: &MemStore) {
    sqlx::query(
        "UPDATE workspace_upload_reservations \
         SET expires_at = now() - interval '1 second' \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(case.org_id)
    .bind(case.blob)
    .execute(pool)
    .await
    .unwrap();
    prune_expired_committed(pool, case.org_id).await.unwrap();

    let reservations: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(case.org_id)
    .bind(case.blob)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(reservations, 0, "the reservation row is left after prune");
    let reserved: i64 =
        sqlx::query_scalar("SELECT reserved_bytes FROM workspace_org_storage WHERE org_id = $1")
            .bind(case.org_id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(reserved, 0, "reserved_bytes after prune: {reserved}");

    let jobs: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(case.org_id)
    .bind(case.blob.to_string())
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(jobs.len(), 1, "blob.reclaim scheduled {} times", jobs.len());
    assert!(
        objects.has(&case.object_key),
        "object missing before reclaim"
    );

    let contributors: Contributors =
        Arc::from(Vec::<Arc<dyn StorageQuotaContributor<PgConnection>>>::new());
    let guard = PgBlobQuotaGuard::new(u64::MAX, contributors);
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(guard));
    let job = DueJob {
        id: jobs[0],
        org_id: case.org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: serde_json::json!({ "blobId": case.blob }),
        run_at_ms: 0,
        attempts: 0,
    };
    let mut tx = pool.begin().await.unwrap();
    handler
        .run(&mut tx, &job, &JobContext { now_ms: 0 })
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let delete_registry = JobRegistry::new()
        .register(Arc::new(BlobDeleteObjectHandler::new(Arc::new(
            objects.clone(),
        ))))
        .unwrap();
    run_due_jobs_for_org(
        pool,
        &delete_registry,
        case.org_id,
        Some(BLOB_DELETE_OBJECT_JOB),
        0,
        10,
    )
    .await
    .unwrap();

    let blobs: i64 = sqlx::query_scalar("SELECT count(*) FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(case.org_id)
        .bind(case.blob)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(blobs, 0, "the blob row is left after reclaim");
    assert!(
        !objects.has(&case.object_key),
        "the object is left after reclaim"
    );
}

#[tokio::test]
async fn purge_first_then_compaction_commit_leaves_only_the_lease_for_prune() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let svc = service(pool.clone());
    let store = store(pool.clone());
    let objects = MemStore::default();
    let case = setup(&pool, &svc, &store, &objects).await;

    let prepared = store
        .prepare_compaction(case.asset, CompactKind::Working)
        .await
        .unwrap();
    svc.purge_asset(&case.me, case.asset).await.unwrap();
    let outcome = store.commit_compaction(prepared).await.unwrap();
    assert_eq!(outcome, CompactOutcome::Gone);

    let booked = assert_before_prune(&pool, &case).await;
    assert_eq!(booked, BLOB_SIZE, "the lease is still booked before prune");
    expire_prune_and_reclaim(&pool, &case, &objects).await;

    pool.close().await;
    db.finish().await;
}

#[tokio::test]
async fn compaction_first_then_purge_leaves_nothing_for_prune_to_free() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let svc = service(pool.clone());
    let store = store(pool.clone());
    let objects = MemStore::default();
    let case = setup(&pool, &svc, &store, &objects).await;

    let outcome = store
        .compact(case.asset, CompactKind::Working)
        .await
        .unwrap();
    assert!(
        matches!(outcome, CompactOutcome::Compacted { .. }),
        "expected a compaction, got {outcome:?}"
    );
    svc.purge_asset(&case.me, case.asset).await.unwrap();

    let booked = assert_before_prune(&pool, &case).await;
    assert_eq!(booked, 0, "pinning already released the lease");
    expire_prune_and_reclaim(&pool, &case, &objects).await;

    pool.close().await;
    db.finish().await;
}

/// Polls until at least `waiting` backends of this test's database are waiting
/// on a lock, so both contenders are provably queued before the holder releases.
async fn wait_until_waiting(pool: &PgPool, waiting: i64) {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() \
               AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if count >= waiting {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "only {count} backend(s) waiting on a lock, wanted {waiting}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Both operations really overlap: the test holds the asset row `FOR UPDATE`,
/// each contender's first blocking lock is that row (compaction takes it
/// `FOR SHARE` in `lock_asset`, purge `FOR UPDATE`; both take only the
/// organizations row `FOR KEY SHARE` before it, which the holder does not
/// take). Polling `pg_stat_activity` proves each contender is queued before
/// the second starts, and releasing grants the lock in queue order, so the
/// expected outcome is certain in every round.
#[tokio::test]
async fn purge_and_compaction_queued_on_the_asset_lock_settle_in_queue_order() {
    let db = TestDb::new().await;
    let pool = server_pool(&db).await;
    let svc = service(pool.clone());
    let store = Arc::new(store(pool.clone()));

    for (round, compaction_first) in [
        (0, true),
        (1, true),
        (2, true),
        (3, false),
        (4, false),
        (5, false),
    ] {
        let objects = MemStore::default();
        let case = setup(&pool, &svc, &store, &objects).await;
        let prepared = store
            .prepare_compaction(case.asset, CompactKind::Working)
            .await
            .unwrap();

        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE")
            .bind(case.org_id)
            .bind(case.asset)
            .fetch_one(&mut *holder)
            .await
            .unwrap();

        let spawn_compaction = |store: Arc<CrdtStore>, prepared| {
            tokio::spawn(async move { store.commit_compaction(prepared).await })
        };
        let spawn_purge = |svc: WorkspaceService, me: WorkspaceCaller, asset| {
            tokio::spawn(async move { svc.purge_asset(&me, asset).await })
        };
        let (compacting, purging) = if compaction_first {
            let compacting = spawn_compaction(Arc::clone(&store), prepared);
            wait_until_waiting(&pool, 1).await;
            let purging = spawn_purge(svc.clone(), case.me.clone(), case.asset);
            wait_until_waiting(&pool, 2).await;
            (compacting, purging)
        } else {
            let purging = spawn_purge(svc.clone(), case.me.clone(), case.asset);
            wait_until_waiting(&pool, 1).await;
            let compacting = spawn_compaction(Arc::clone(&store), prepared);
            wait_until_waiting(&pool, 2).await;
            (compacting, purging)
        };
        holder.rollback().await.unwrap();

        let outcome = compacting
            .await
            .unwrap()
            .unwrap_or_else(|err| panic!("round {round}: compaction failed: {err:?}"));
        purging.await.unwrap().unwrap();
        if compaction_first {
            assert!(
                matches!(outcome, CompactOutcome::Compacted { .. }),
                "round {round}: queued first, compaction must commit first, got {outcome:?}"
            );
        } else {
            assert_eq!(
                outcome,
                CompactOutcome::Gone,
                "round {round}: queued first, purge must win and compaction must see Gone"
            );
        }
        eprintln!(
            "round {round}: {} ({outcome:?})",
            if compaction_first {
                "compaction-first"
            } else {
                "purge-first"
            }
        );

        let booked = assert_before_prune(&pool, &case).await;
        assert_eq!(
            booked,
            if compaction_first { 0 } else { BLOB_SIZE },
            "round {round}: booked reservations"
        );
        expire_prune_and_reclaim(&pool, &case, &objects).await;
    }

    pool.close().await;
    db.finish().await;
}
