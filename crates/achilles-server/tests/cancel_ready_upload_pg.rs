#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! W4-41: cancelling a `ready` upload that was never attached, against real PostgreSQL.
//! One transaction releases the Workspace reservation once and schedules `blob.reclaim`; the
//! object is deleted by that job, never inside the request. Covers the ledger end state, the
//! attach/complete/prune races, double cancel, and a connection cut during COMMIT.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobDeleteObjectHandler, BlobError,
    BlobReclaimHandler, BlobService, BoxFuture, Caller, NewBlob, ObjectStore, StoreError,
    VerifiedObject, content_disposition, staging_key,
};
use achilles_core::request_id::RequestId;
use achilles_core::s3_config::S3Config;
use achilles_db::jobs::{
    DueJob, JobContext, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::WorkspaceService;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::storage::{Contributors, PgBlobQuotaGuard, PgUploadReservationReleaser};
use bytes::Bytes;
use sha2_011::{Digest, Sha256};
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

const LIMIT: u64 = 1_000_000;

/// One stored object: bytes, stored content type, stored disposition.
type StoredObject = (Vec<u8>, Option<String>, Option<String>);
/// The verification gate: `(entered, release)` notifications.
type ReadGate = (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>);

/// In-memory object store; `read_pause` holds verification open for the disconnect race.
#[derive(Clone, Default)]
struct MemStore {
    objects: Arc<Mutex<HashMap<String, StoredObject>>>,
    deletes: Arc<Mutex<Vec<String>>>,
    read_pause: Arc<Mutex<Option<ReadGate>>>,
}

impl MemStore {
    fn put(&self, key: &str, bytes: &[u8], content_type: &str, filename: &str) {
        self.objects.lock().unwrap().insert(
            key.to_owned(),
            (
                bytes.to_vec(),
                Some(content_type.to_owned()),
                Some(content_disposition(filename)),
            ),
        );
    }

    fn has(&self, key: &str) -> bool {
        self.objects.lock().unwrap().contains_key(key)
    }

    fn has_key_containing(&self, needle: &str) -> bool {
        self.objects
            .lock()
            .unwrap()
            .keys()
            .any(|key| key.contains(needle))
    }

    fn deletes(&self) -> Vec<String> {
        self.deletes.lock().unwrap().clone()
    }

    fn arm_read_pause(&self) -> ReadGate {
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        *self.read_pause.lock().unwrap() = Some((entered.clone(), release.clone()));
        (entered, release)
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
                .map(|(bytes, _, _)| bytes.len() as u64))
        })
    }

    fn copy<'a>(&'a self, from: &'a str, to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut objects = self.objects.lock().unwrap();
            match objects.get(from).cloned() {
                Some(value) => {
                    objects.insert(to.to_owned(), value);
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
            let pause = self.read_pause.lock().unwrap().clone();
            if let Some((entered, release)) = pause {
                entered.notify_one();
                release.notified().await;
            }
            let objects = self.objects.lock().unwrap();
            let (bytes, content_type, disposition) =
                objects.get(key).cloned().ok_or(StoreError::Missing)?;
            Ok(VerifiedObject {
                length: bytes.len() as u64,
                sha256: Sha256::digest(&bytes).into(),
                prefix: bytes.clone(),
                content_type,
                content_disposition: disposition,
            })
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.deletes.lock().unwrap().push(key.to_owned());
            self.objects.lock().unwrap().remove(key);
            Ok(())
        })
    }

    fn put<'a>(
        &'a self,
        key: &'a str,
        bytes: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.objects.lock().unwrap().insert(
                key.to_owned(),
                (bytes.to_vec(), Some(content_type.to_owned()), None),
            );
            Ok(())
        })
    }
}

struct Fixture {
    db: pg::TestDb,
    perm: Arc<dyn PermissionService>,
    store: Arc<MemStore>,
    service: Arc<BlobService>,
    workspace: Arc<WorkspaceService>,
}

fn s3_config() -> S3Config {
    S3Config {
        endpoint: "http://s3.internal:8333".to_owned(),
        public_endpoint: "https://blobs.example.test".to_owned(),
        bucket: "achilles-test".to_owned(),
        region: "us-east-1".to_owned(),
        access_key_id: "test-key".to_owned(),
        secret_access_key: "test-secret".to_owned(),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    }
}

impl Fixture {
    async fn new() -> Self {
        let db = pg::TestDb::new().await;
        let store = Arc::new(MemStore::default());
        let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(db.pool.clone()));
        let contributors: Contributors = Arc::from(Vec::new());
        let guard = Arc::new(PgBlobQuotaGuard::new(LIMIT, contributors.clone()));
        let service = Arc::new(
            BlobService::new(db.pool.clone(), perm.clone(), store.clone(), s3_config())
                .with_quota_guard(guard),
        );
        let hooks = achilles_workspace::WorkspaceHooks::builder()
            .with_storage_quota_bytes(LIMIT)
            .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
            .build()
            .unwrap();
        let workspace = Arc::new(WorkspaceService::new(db.pool.clone(), perm.clone(), hooks));
        Self {
            db,
            perm,
            store,
            service,
            workspace,
        }
    }

    async fn create_org(&self, name: &str) -> Uuid {
        let org_id = Uuid::now_v7();
        sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, $2)")
            .bind(org_id)
            .bind(name)
            .execute(&self.db.pool)
            .await
            .unwrap();
        org_id
    }

    async fn create_user(&self, org_id: Uuid, role: &str) -> Uuid {
        let user_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) \
             VALUES ($1, 'Test User', '$argon2id$v=19$m=19456,t=2,p=1$fake$fake', 'active')",
        )
        .bind(user_id)
        .execute(&self.db.pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
            .bind(Uuid::now_v7())
            .bind(org_id)
            .bind(user_id)
            .bind(role)
            .execute(&self.db.pool)
            .await
            .unwrap();
        user_id
    }

    async fn finish(self) {
        self.db.finish().await;
    }
}

fn caller(org_id: Uuid, user_id: Uuid) -> Caller {
    Caller {
        org_id,
        user_id,
        is_guest: false,
        request_id: Some(RequestId::from_header(Some("req-cancel-ready-test"))),
    }
}

fn workspace_caller(org_id: Uuid, user_id: Uuid) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id,
        org_id,
        role: OrgRole::Member,
        request_id: Some(RequestId::from_header(Some("req-cancel-ready-test"))),
    }
}

/// Creates a reserved upload, lands its bytes in the store, and completes it: `ready` with a
/// live Workspace reservation, exactly the uploads-panel state after a failed attach.
async fn make_ready_reserved(f: &Fixture, who: &Caller, name: &str) -> (Uuid, i64, String) {
    let data = format!("drive-bytes-{name}").into_bytes();
    let created = f
        .service
        .create_with_quota(
            who,
            NewBlob {
                filename: name.to_owned(),
                content_type: "text/plain".to_owned(),
                size_bytes: i64::try_from(data.len()).unwrap(),
                sha256: hex::encode(Sha256::digest(&data)),
            },
        )
        .await
        .unwrap();
    f.store.put(
        &staging_key(who.org_id, created.blob.id),
        &data,
        "text/plain",
        name,
    );
    let ready = f.service.complete(who, created.blob.id).await.unwrap();
    let size = ready.size_bytes;
    let key = sqlx::query_scalar::<_, String>(
        "SELECT storage_key FROM blobs WHERE org_id = $1 AND id = $2",
    )
    .bind(who.org_id)
    .bind(created.blob.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    (created.blob.id, size, key)
}

async fn storage_row(pool: &PgPool, org_id: Uuid) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_optional(pool)
    .await
    .unwrap()
    .unwrap_or((0, 0, 0))
}

async fn reservation_count(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn reclaim_jobs(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2 \
           AND status = 'pending'",
    )
    .bind(org_id)
    .bind(blob_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn cancelled_audits(pool: &PgPool, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE object_id = $1 AND action = 'blob.cancelled'",
    )
    .bind(blob_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn blob_row(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> Option<(String, Option<String>)> {
    sqlx::query_as("SELECT status, storage_key FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(blob_id)
        .fetch_optional(pool)
        .await
        .unwrap()
}

/// Runs the post-commit `blob.delete_object` jobs the reclaim scheduled, so assertions see the
/// object the full flow deletes.
async fn drain_delete_object(f: &Fixture, org_id: Uuid) {
    let registry = JobRegistry::new()
        .register(Arc::new(BlobDeleteObjectHandler::new(f.store.clone())))
        .unwrap();
    run_due_jobs_for_org(
        &f.db.pool,
        &registry,
        org_id,
        Some(BLOB_DELETE_OBJECT_JOB),
        0,
        10,
    )
    .await
    .unwrap();
}

/// Runs one due `blob.reclaim` for the blob through the real handler, in its own transaction.
async fn run_reclaim(f: &Fixture, org_id: Uuid, blob_id: Uuid) {
    let contributors: Contributors = Arc::from(Vec::new());
    let guard = Arc::new(PgBlobQuotaGuard::new(LIMIT, contributors));
    let handler = BlobReclaimHandler::new().with_quota_guard(guard);
    let job = DueJob {
        id: Uuid::now_v7(),
        org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: serde_json::json!({ "blobId": blob_id }),
        run_at_ms: 0,
        attempts: 0,
    };
    let mut tx = f.db.pool.begin().await.unwrap();
    handler
        .run(&mut tx, &job, &JobContext { now_ms: 0 })
        .await
        .unwrap();
    tx.commit().await.unwrap();
    drain_delete_object(f, org_id).await;
}

/// Pending `blob.reclaim` job ids for the blob, earliest `run_at` first.
async fn pending_reclaim_job_ids(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT id FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2 \
           AND status = 'pending' \
         ORDER BY run_at ASC, id ASC",
    )
    .bind(org_id)
    .bind(blob_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Runs the handler for one real pending job row, so its superseded-by-a-later-job check sees
/// the row it belongs to.
async fn run_reclaim_job(f: &Fixture, job_id: Uuid) {
    let row: (Uuid, serde_json::Value, i64) = sqlx::query_as(
        "SELECT org_id, payload, trunc(extract(epoch FROM run_at) * 1000)::bigint \
         FROM scheduled_jobs WHERE id = $1",
    )
    .bind(job_id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    let contributors: Contributors = Arc::from(Vec::new());
    let guard = Arc::new(PgBlobQuotaGuard::new(LIMIT, contributors));
    let handler = BlobReclaimHandler::new().with_quota_guard(guard);
    let job = DueJob {
        id: job_id,
        org_id: row.0,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: row.1,
        run_at_ms: row.2,
        attempts: 0,
    };
    let org_id = row.0;
    let mut tx = f.db.pool.begin().await.unwrap();
    handler
        .run(&mut tx, &job, &JobContext { now_ms: 0 })
        .await
        .unwrap();
    tx.commit().await.unwrap();
    drain_delete_object(f, org_id).await;
}

#[tokio::test]
async fn ready_cancel_releases_reservation_once_and_reclaim_deletes_the_object() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    let (blob_id, size, key) = make_ready_reserved(&f, &me, "orphan.txt").await;
    assert_eq!(storage_row(pool, org_id).await, (0, 0, size));
    assert_eq!(reservation_count(pool, org_id, blob_id).await, 1);
    let deletes_before = f.store.deletes().len();

    f.service.cancel(&me, blob_id).await.unwrap();

    assert_eq!(reservation_count(pool, org_id, blob_id).await, 0);
    assert_eq!(
        storage_row(pool, org_id).await,
        (0, 0, 0),
        "space is back at once"
    );
    assert_eq!(
        blob_row(pool, org_id, blob_id)
            .await
            .map(|(s, _)| s)
            .as_deref(),
        Some("ready")
    );
    assert_eq!(reclaim_jobs(pool, org_id, blob_id).await, 1);
    assert_eq!(cancelled_audits(pool, blob_id).await, 1);
    assert_eq!(
        f.store.deletes().len(),
        deletes_before,
        "the object is deleted by blob.reclaim, never inside the request"
    );
    assert!(f.store.has(&key));

    // Idempotent: the same success, and reserved_bytes does not move twice.
    f.service.cancel(&me, blob_id).await.unwrap();
    f.service.cancel(&me, blob_id).await.unwrap();
    assert_eq!(storage_row(pool, org_id).await, (0, 0, 0));
    assert_eq!(reservation_count(pool, org_id, blob_id).await, 0);
    assert_eq!(reclaim_jobs(pool, org_id, blob_id).await, 1);
    assert_eq!(cancelled_audits(pool, blob_id).await, 1);

    run_reclaim(&f, org_id, blob_id).await;
    assert_eq!(blob_row(pool, org_id, blob_id).await, None);
    assert!(!f.store.has(&key));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM permission_tuples WHERE object_type = 'blob' AND object_id = $1",
        )
        .bind(blob_id)
        .fetch_one(pool)
        .await
        .unwrap(),
        0
    );
    f.finish().await;
}

#[tokio::test]
async fn attached_blob_cancel_conflicts_and_keeps_the_file_bytes() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    let (blob_id, size, key) = make_ready_reserved(&f, &me, "attached.txt").await;
    let asset = f
        .workspace
        .attach_file(&workspace_caller(org_id, user_id), blob_id, None, None)
        .await
        .unwrap();
    assert_eq!(storage_row(pool, org_id).await, (size, 0, 0));

    assert!(matches!(
        f.service.cancel(&me, blob_id).await,
        Err(BlobError::Conflict)
    ));
    assert_eq!(storage_row(pool, org_id).await, (size, 0, 0));
    assert_eq!(reclaim_jobs(pool, org_id, blob_id).await, 0);
    assert_eq!(cancelled_audits(pool, blob_id).await, 0);
    assert!(f.store.has(&key));
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2",
        )
        .bind(org_id)
        .bind(asset.id)
        .fetch_one(pool)
        .await
        .unwrap(),
        1
    );
    f.finish().await;
}

/// Cancel, attach, detach, cancel again: the second cancel writes nothing (the detach already
/// scheduled the waiting reclaim), and the bytes survive the first job's grace boundary, deleted
/// only by the job the last detach scheduled.
#[tokio::test]
async fn cancel_attach_detach_cancel_reclaims_only_after_the_last_detach() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let ws = workspace_caller(org_id, user_id);
    let pool = &f.db.pool;

    let (blob_id, _size, key) = make_ready_reserved(&f, &me, "reattach.txt").await;
    f.service.cancel(&me, blob_id).await.unwrap();
    assert_eq!(
        pending_reclaim_job_ids(pool, org_id, blob_id).await.len(),
        1
    );
    assert_eq!(cancelled_audits(pool, blob_id).await, 1);

    let asset = f
        .workspace
        .attach_file(&ws, blob_id, None, None)
        .await
        .unwrap();
    assert!(matches!(
        f.service.cancel(&me, blob_id).await,
        Err(BlobError::Conflict)
    ));
    f.workspace.trash_asset(&ws, asset.id).await.unwrap();
    f.workspace.purge_asset(&ws, asset.id).await.unwrap();
    let jobs = pending_reclaim_job_ids(pool, org_id, blob_id).await;
    assert_eq!(jobs.len(), 2, "the detach scheduled its own reclaim");

    f.service.cancel(&me, blob_id).await.unwrap();
    assert_eq!(
        pending_reclaim_job_ids(pool, org_id, blob_id).await,
        jobs,
        "the repeat cancel writes no job while one waits"
    );
    assert_eq!(cancelled_audits(pool, blob_id).await, 1);

    // The first job's grace boundary passes: superseded by the detach job, bytes stay.
    run_reclaim_job(&f, jobs[0]).await;
    assert!(blob_row(pool, org_id, blob_id).await.is_some());
    assert!(f.store.has(&key));

    // The detach job's boundary: row and object go.
    run_reclaim_job(&f, jobs[1]).await;
    assert_eq!(blob_row(pool, org_id, blob_id).await, None);
    assert!(!f.store.has(&key));
    f.finish().await;
}

/// The barrier-started race, 20 rounds on fresh blobs: never a file whose bytes are gone,
/// never a double release. Attach-first ends in a 409 cancel; cancel-first may still attach
/// (the 24h reclaim grace is for re-reference), and the reclaim run then keeps the blob.
#[tokio::test]
async fn cancel_vs_attach_race_never_loses_bytes() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    for round in 0..20 {
        let (blob_id, _size, key) = make_ready_reserved(&f, &me, &format!("race{round}.txt")).await;
        let barrier = Arc::new(Barrier::new(2));
        let attach = {
            let workspace = f.workspace.clone();
            let barrier = barrier.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                workspace
                    .attach_file(&workspace_caller(org_id, user_id), blob_id, None, None)
                    .await
            })
        };
        let cancel = {
            let service = f.service.clone();
            let barrier = barrier.clone();
            let me = me.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                service.cancel(&me, blob_id).await
            })
        };
        let attach_result = attach.await.unwrap();
        let cancel_result = cancel.await.unwrap();

        let file_exists = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM workspace_file_versions WHERE org_id = $1 AND blob_id = $2",
        )
        .bind(org_id)
        .bind(blob_id)
        .fetch_one(pool)
        .await
        .unwrap()
            == 1;
        let row = blob_row(pool, org_id, blob_id).await;
        assert!(
            row.is_some(),
            "round {round}: the blob row must survive the race"
        );
        assert!(
            f.store.has(&key),
            "round {round}: the object must survive the race (cancel={}, attach ok={})",
            cancel_result.is_ok(),
            attach_result.is_ok()
        );
        match (&attach_result, &cancel_result) {
            (Ok(_), Err(BlobError::Conflict)) => {
                assert!(file_exists, "round {round}: attach won, so the file exists");
            }
            (Ok(_), Ok(())) => {
                // Cancel committed first; the later attach is a re-reference inside the grace
                // period. The scheduled reclaim must now keep the blob.
                assert!(
                    file_exists,
                    "round {round}: both ok means the file was created"
                );
                run_reclaim(&f, org_id, blob_id).await;
                assert!(
                    blob_row(pool, org_id, blob_id).await.is_some(),
                    "round {round}: reclaim kept the attached blob"
                );
                assert!(f.store.has(&key), "round {round}: reclaim kept the bytes");
            }
            (Err(_), Ok(())) => {
                assert!(!file_exists, "round {round}: cancel won, so no file exists");
            }
            (Err(attach_err), Err(cancel_err)) => {
                panic!(
                    "round {round}: both refused (attach {attach_err:?}, cancel {cancel_err:?})"
                );
            }
            other => {
                panic!("round {round}: unexpected race outcome {other:?}");
            }
        }
        let (_, _, reserved) = storage_row(pool, org_id).await;
        assert_eq!(
            reserved, 0,
            "round {round}: no reservation may leak or double-free"
        );
        assert_eq!(reservation_count(pool, org_id, blob_id).await, 0);
    }
    f.finish().await;
}

#[tokio::test]
async fn two_cancels_at_once_both_succeed_and_release_once() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    for round in 0..20 {
        let (blob_id, size, _key) =
            make_ready_reserved(&f, &me, &format!("double{round}.txt")).await;
        assert_eq!(storage_row(pool, org_id).await.2, size, "round {round}");
        let barrier = Arc::new(Barrier::new(2));
        let spawn_cancel = |barrier: Arc<Barrier>| {
            let service = f.service.clone();
            let me = me.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                service.cancel(&me, blob_id).await
            })
        };
        let first = spawn_cancel(barrier.clone());
        let second = spawn_cancel(barrier);
        first.await.unwrap().unwrap();
        second.await.unwrap().unwrap();
        assert_eq!(
            reservation_count(pool, org_id, blob_id).await,
            0,
            "round {round}"
        );
        assert_eq!(storage_row(pool, org_id).await, (0, 0, 0), "round {round}");
        assert_eq!(
            reclaim_jobs(pool, org_id, blob_id).await,
            1,
            "round {round}"
        );
        assert_eq!(cancelled_audits(pool, blob_id).await, 1, "round {round}");
    }
    f.finish().await;
}

#[tokio::test]
async fn prune_racing_cancel_releases_the_space_once() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    for round in 0..20 {
        let (blob_id, _size, _key) =
            make_ready_reserved(&f, &me, &format!("prune{round}.txt")).await;
        sqlx::query(
            "UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 minute' \
             WHERE org_id = $1 AND blob_id = $2",
        )
        .bind(org_id)
        .bind(blob_id)
        .execute(pool)
        .await
        .unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let prune_pool = pool.clone();
        let prune = {
            let barrier = barrier.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                achilles_workspace::storage::prune_expired_committed(&prune_pool, org_id).await
            })
        };
        let cancel = {
            let service = f.service.clone();
            let barrier = barrier.clone();
            let me = me.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                service.cancel(&me, blob_id).await
            })
        };
        prune.await.unwrap().unwrap();
        cancel.await.unwrap().unwrap();
        assert_eq!(
            reservation_count(pool, org_id, blob_id).await,
            0,
            "round {round}"
        );
        assert_eq!(storage_row(pool, org_id).await, (0, 0, 0), "round {round}");
        assert!(
            reclaim_jobs(pool, org_id, blob_id).await >= 1,
            "round {round}"
        );
    }

    // Sequential orders end the same way.
    let (blob_id, _size, _key) = make_ready_reserved(&f, &me, "prune-first.txt").await;
    sqlx::query(
        "UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 minute' \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .execute(pool)
    .await
    .unwrap();
    achilles_workspace::storage::prune_expired_committed(pool, org_id)
        .await
        .unwrap();
    f.service.cancel(&me, blob_id).await.unwrap();
    assert_eq!(storage_row(pool, org_id).await, (0, 0, 0));

    let (blob_id, _size, _key) = make_ready_reserved(&f, &me, "cancel-first.txt").await;
    f.service.cancel(&me, blob_id).await.unwrap();
    let outcome = achilles_workspace::storage::prune_expired_committed(pool, org_id)
        .await
        .unwrap();
    assert_eq!(outcome.released_bytes, 0);
    assert_eq!(storage_row(pool, org_id).await, (0, 0, 0));
    f.finish().await;
}

#[tokio::test]
async fn cancel_racing_a_detached_completion_leaves_a_consistent_state() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    for round in 0..20 {
        let data = format!("inflight-{round}").into_bytes();
        let created = f
            .service
            .create_with_quota(
                &me,
                NewBlob {
                    filename: format!("inflight{round}.txt"),
                    content_type: "text/plain".to_owned(),
                    size_bytes: i64::try_from(data.len()).unwrap(),
                    sha256: hex::encode(Sha256::digest(&data)),
                },
            )
            .await
            .unwrap();
        let blob_id = created.blob.id;
        f.store.put(
            &staging_key(org_id, blob_id),
            &data,
            "text/plain",
            &format!("inflight{round}.txt"),
        );
        // Hold the completion after its S3 copy, before its commit (the disconnect window).
        let (entered, release) = f.store.arm_read_pause();
        let completing = {
            let service = f.service.clone();
            let me = me.clone();
            tokio::spawn(async move { service.complete(&me, blob_id).await })
        };
        tokio::time::timeout(Duration::from_secs(10), entered.notified())
            .await
            .expect("the completion must reach verification");
        f.service.cancel(&me, blob_id).await.unwrap();
        release.notify_one();
        let completed = completing.await.unwrap();
        assert!(
            matches!(completed, Err(BlobError::NotFound)),
            "round {round}: a completion whose row was cancelled finds no winner row: {completed:?}"
        );
        assert_eq!(blob_row(pool, org_id, blob_id).await, None, "round {round}");
        assert!(
            !f.store.has_key_containing(&blob_id.to_string()),
            "round {round}: no final or staging object may outlive its cancelled row"
        );
        assert_eq!(storage_row(pool, org_id).await, (0, 0, 0), "round {round}");
        assert_eq!(
            reservation_count(pool, org_id, blob_id).await,
            0,
            "round {round}"
        );
    }
    *f.store.read_pause.lock().unwrap() = None;
    f.finish().await;
}

/// A service whose cancel commit reports a lost response while the real transaction settles
/// late (commits when `land`, rolls back otherwise) — the seam `complete` already uses.
fn seam_service(
    f: &Fixture,
    started: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    land: bool,
) -> Arc<BlobService> {
    let contributors: Contributors = Arc::from(Vec::new());
    let guard = Arc::new(PgBlobQuotaGuard::new(LIMIT, contributors));
    Arc::new(
        BlobService::new(
            f.db.pool.clone(),
            f.perm.clone(),
            f.store.clone(),
            s3_config(),
        )
        .with_quota_guard(guard)
        .with_commit_seam_for_test(Arc::new(move |tx| {
            let started = started.clone();
            let release = release.clone();
            Box::pin(async move {
                started.notify_one();
                tokio::spawn(async move {
                    release.notified().await;
                    if land {
                        let _ = tx.commit().await;
                    } else {
                        drop(tx);
                    }
                });
                Err(sqlx::Error::Io(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "commit response lost",
                )))
            })
        })),
    )
}

async fn wait_until<F, Fut>(what: &str, mut cond: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        if cond().await {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for {what}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn commit_cut_after_landing_releases_once_and_a_repeat_cancel_ends_right() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    let (blob_id, size, key) = make_ready_reserved(&f, &me, "cut-landed.txt").await;
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let seam = seam_service(&f, started.clone(), release.clone(), true);

    let attempt = {
        let seam = seam.clone();
        let me = me.clone();
        tokio::spawn(async move { seam.cancel(&me, blob_id).await })
    };
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("the cancel commit seam must run");
    release.notify_one();
    let outcome = attempt.await.unwrap();
    assert!(
        matches!(outcome, Err(BlobError::Internal(_))),
        "the lost commit response is an internal error to the caller: {outcome:?}"
    );

    wait_until("the landed cancel to release the reservation", || async {
        reservation_count(pool, org_id, blob_id).await == 0
    })
    .await;
    assert_eq!(storage_row(pool, org_id).await, (0, 0, 0));
    assert!(reclaim_jobs(pool, org_id, blob_id).await >= 1);
    assert_eq!(
        blob_row(pool, org_id, blob_id)
            .await
            .map(|(s, _)| s)
            .as_deref(),
        Some("ready")
    );
    assert!(f.store.has(&key), "nothing was deleted in the cut request");

    // A repeat by the uploader ends in the right state and releases nothing twice.
    f.service.cancel(&me, blob_id).await.unwrap();
    assert_eq!(storage_row(pool, org_id).await, (0, 0, 0));

    // And the blob is still attachable with its bytes: nothing in use was deleted.
    f.workspace
        .attach_file(&workspace_caller(org_id, user_id), blob_id, None, None)
        .await
        .unwrap();
    assert!(f.store.has(&key));
    assert_eq!(storage_row(pool, org_id).await, (size, 0, 0));
    run_reclaim(&f, org_id, blob_id).await;
    assert!(f.store.has(&key), "reclaim keeps the now-attached blob");
    f.finish().await;
}

#[tokio::test]
async fn commit_cut_rolled_back_keeps_the_reservation_until_a_repeat_cancel() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let me = caller(org_id, user_id);
    let pool = &f.db.pool;

    let (blob_id, size, key) = make_ready_reserved(&f, &me, "cut-rolled.txt").await;
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let seam = seam_service(&f, started.clone(), release.clone(), false);

    let attempt = {
        let seam = seam.clone();
        let me = me.clone();
        tokio::spawn(async move { seam.cancel(&me, blob_id).await })
    };
    tokio::time::timeout(Duration::from_secs(10), started.notified())
        .await
        .expect("the cancel commit seam must run");
    release.notify_one();
    let outcome = attempt.await.unwrap();
    assert!(
        matches!(outcome, Err(BlobError::Internal(_))),
        "{outcome:?}"
    );

    // The rolled-back transaction changed nothing: the repeat cancel releases exactly once.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(storage_row(pool, org_id).await, (0, 0, size));
    assert_eq!(reservation_count(pool, org_id, blob_id).await, 1);
    assert_eq!(reclaim_jobs(pool, org_id, blob_id).await, 0);
    assert!(f.store.has(&key));

    f.service.cancel(&me, blob_id).await.unwrap();
    assert_eq!(storage_row(pool, org_id).await, (0, 0, 0));
    assert_eq!(reservation_count(pool, org_id, blob_id).await, 0);
    assert!(reclaim_jobs(pool, org_id, blob_id).await >= 1);
    assert!(f.store.has(&key));
    f.finish().await;
}
