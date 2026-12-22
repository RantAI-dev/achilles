#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `office_import_jobs` against PostgreSQL: enqueue ownership and readiness, the two-phase
//! run, cancel racing `prepare`, a `prepare` panic, lease expiry recovery, semaphore
//! refusal, and org scoping. Releases go through a recording guard so each settlement's
//! exactly-once release is asserted directly. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use achilles_blobs::{BlobError, BlobQuotaGuard, BoxFuture as BlobBoxFuture};
use achilles_core::error_codes::ErrorCode;
use achilles_db::BoxFuture;
use achilles_office::OfficeError;
use achilles_office::format::OfficeFormat;
use achilles_office::jobs::{
    OfficeImportHandler, OfficeImportJob, OfficeImportService, PreparedImport,
};
use achilles_office::semaphore::OfficeSemaphore;
use pg::TestDb;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

/// A quota guard that records every release, so tests prove exactly-once settlement.
#[derive(Clone, Default)]
struct RecordingGuard {
    released: Arc<Mutex<Vec<Uuid>>>,
}

impl RecordingGuard {
    fn released(&self) -> Vec<Uuid> {
        self.released.lock().unwrap().clone()
    }
}

impl BlobQuotaGuard for RecordingGuard {
    fn reserve<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
        _size_bytes: i64,
        _ttl: Duration,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async move {
            self.released.lock().unwrap().push(blob_id);
            Ok(())
        })
    }

    fn extend<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _blob_id: Uuid,
    ) -> BlobBoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Default)]
struct Counters {
    prepare: AtomicUsize,
    commit: AtomicUsize,
}

struct OkHandler {
    asset: Uuid,
    counters: Arc<Counters>,
}

impl OfficeImportHandler for OkHandler {
    fn prepare<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        Box::pin(async move {
            self.counters.prepare.fetch_add(1, Ordering::SeqCst);
            Ok(PreparedImport::new(()))
        })
    }

    fn commit<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
        _prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async move {
            self.counters.commit.fetch_add(1, Ordering::SeqCst);
            Ok(self.asset)
        })
    }
}

struct PrepareFailHandler {
    err: OfficeError,
    counters: Arc<Counters>,
}

impl OfficeImportHandler for PrepareFailHandler {
    fn prepare<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        Box::pin(async move {
            self.counters.prepare.fetch_add(1, Ordering::SeqCst);
            Err(self.err.clone())
        })
    }

    fn commit<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
        _prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async move {
            self.counters.commit.fetch_add(1, Ordering::SeqCst);
            Ok(Uuid::now_v7())
        })
    }
}

/// Panics while constructing the future, before anything is returned to poll.
struct SyncPanicPrepareHandler;

impl OfficeImportHandler for SyncPanicPrepareHandler {
    fn prepare<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        panic!("boom before the future exists")
    }

    fn commit<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
        _prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async { Ok(Uuid::now_v7()) })
    }
}

struct PanicPrepareHandler;

impl OfficeImportHandler for PanicPrepareHandler {
    fn prepare<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        Box::pin(async move { panic!("boom in prepare") })
    }

    fn commit<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
        _prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async { Ok(Uuid::now_v7()) })
    }
}

struct BlockingPrepareHandler {
    entered: Arc<Notify>,
    release: Arc<Notify>,
    counters: Arc<Counters>,
}

impl OfficeImportHandler for BlockingPrepareHandler {
    fn prepare<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        Box::pin(async move {
            self.counters.prepare.fetch_add(1, Ordering::SeqCst);
            self.entered.notify_one();
            self.release.notified().await;
            Ok(PreparedImport::new(()))
        })
    }

    fn commit<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
        _prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async move {
            self.counters.commit.fetch_add(1, Ordering::SeqCst);
            Ok(Uuid::now_v7())
        })
    }
}

/// Writes a row in `commit`, then fails: the savepoint must roll the write back.
struct CommitFailHandler;

impl OfficeImportHandler for CommitFailHandler {
    fn prepare<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<PreparedImport, OfficeError>> {
        Box::pin(async { Ok(PreparedImport::new(())) })
    }

    fn commit<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        _job: &'a OfficeImportJob,
        _prepared: PreparedImport,
    ) -> BoxFuture<'a, Result<Uuid, OfficeError>> {
        Box::pin(async move {
            sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Orphan')")
                .bind(Uuid::now_v7())
                .execute(&mut *tx)
                .await
                .map_err(|err| OfficeError::Internal(err.to_string()))?;
            Err(OfficeError::PayloadTooLarge)
        })
    }
}

fn service(
    pool: PgPool,
    semaphore: Arc<OfficeSemaphore>,
    guard: RecordingGuard,
) -> OfficeImportService {
    service_with_lease(pool, semaphore, guard, Duration::from_secs(60))
}

fn service_with_lease(
    pool: PgPool,
    semaphore: Arc<OfficeSemaphore>,
    guard: RecordingGuard,
    lease_ttl: Duration,
) -> OfficeImportService {
    OfficeImportService::new(pool, semaphore, Arc::new(guard), lease_ttl)
}

fn default_service(pool: PgPool, guard: RecordingGuard) -> OfficeImportService {
    service(
        pool,
        Arc::new(OfficeSemaphore::with_wait_timeout(
            4,
            Duration::from_secs(1),
        )),
        guard,
    )
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Office Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn person(pool: &PgPool) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Office Person', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    user
}

async fn blob(pool: &PgPool, org_id: Uuid, uploaded_by: Option<Uuid>, status: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, decode('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'hex'), \
                 3, 'application/zip', 'book.xlsx', $3, $4, \
                 CASE WHEN $4 = 'ready' THEN 'office/' || $1::text END, now() + interval '1 hour', \
                 CASE WHEN $4 = 'ready' THEN now() END)",
    )
    .bind(id)
    .bind(org_id)
    .bind(uploaded_by)
    .bind(status)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn reclaim_count(pool: &PgPool, org_id: Uuid, blob_id: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org_id)
    .bind(blob_id.to_string())
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn enqueue(
    service: &OfficeImportService,
    org_id: Uuid,
    created_by: Uuid,
    source_blob_id: Uuid,
) -> Uuid {
    let view = service
        .enqueue_job(
            org_id,
            created_by,
            source_blob_id,
            OfficeFormat::Xlsx,
            None,
            "req-import-1",
        )
        .await
        .unwrap();
    assert_eq!(view.status.as_str(), "queued");
    view.id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enqueue_creates_a_queued_view_with_nulls() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;

    let view = service
        .enqueue_job(org_id, user, source, OfficeFormat::Docx, None, "req-202")
        .await
        .unwrap();
    assert_eq!(view.format, "docx");
    assert_eq!(view.status.as_str(), "queued");
    assert_eq!(view.result_asset_id, None);
    assert_eq!(view.error, None);
    assert_eq!(view.started_at, None);
    assert_eq!(view.finished_at, None);
    assert!(view.created_at.ends_with('Z'));
    assert_eq!(view.created_at.len(), 24, "{}", view.created_at);

    let read_back = service.get_job(org_id, view.id).await.unwrap().unwrap();
    assert_eq!(read_back, view);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 0);
    assert!(guard.released().is_empty());
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enqueue_refuses_foreign_unready_and_duplicate_source_blobs() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let other_org = org(&db.pool).await;
    let user = person(&db.pool).await;
    let other_user = person(&db.pool).await;
    let service = default_service(db.pool.clone(), RecordingGuard::default());

    // Another user's blob in the same org: not found, never leaked.
    let theirs = blob(&db.pool, org_id, Some(other_user), "ready").await;
    let err = service
        .enqueue_job(org_id, user, theirs, OfficeFormat::Csv, None, "r1")
        .await
        .unwrap_err();
    assert_eq!(err, OfficeError::NotFound);
    assert_eq!(err.status(), 404);

    // A blob in another org, even uploaded by the caller.
    let foreign = blob(&db.pool, other_org, Some(user), "ready").await;
    let err = service
        .enqueue_job(org_id, user, foreign, OfficeFormat::Csv, None, "r2")
        .await
        .unwrap_err();
    assert_eq!(err, OfficeError::NotFound);

    // Missing entirely.
    let err = service
        .enqueue_job(org_id, user, Uuid::now_v7(), OfficeFormat::Csv, None, "r3")
        .await
        .unwrap_err();
    assert_eq!(err, OfficeError::NotFound);

    // Owned but not ready.
    let pending = blob(&db.pool, org_id, Some(user), "pending").await;
    let err = service
        .enqueue_job(org_id, user, pending, OfficeFormat::Csv, None, "r4")
        .await
        .unwrap_err();
    assert_eq!(err, OfficeError::Conflict);
    assert_eq!(err.status(), 409);
    assert_eq!(err.code(), ErrorCode::Conflict.as_str());

    // One job per source blob: the second claim conflicts.
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    enqueue(&service, org_id, user, source).await;
    let err = service
        .enqueue_job(org_id, user, source, OfficeFormat::Xlsx, None, "r5")
        .await
        .unwrap_err();
    assert_eq!(err, OfficeError::Conflict);
    assert_eq!(err.status(), 409);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn run_job_success_settles_and_releases_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = Arc::new(default_service(db.pool.clone(), guard.clone()));
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;
    let asset = Uuid::now_v7();
    let counters = Arc::new(Counters::default());
    let handler = OkHandler {
        asset,
        counters: Arc::clone(&counters),
    };

    let view = service.run_job(org_id, job_id, &handler).await.unwrap();
    assert_eq!(view.status.as_str(), "succeeded");
    assert_eq!(view.result_asset_id, Some(asset));
    assert_eq!(view.error, None);
    assert!(view.started_at.is_some());
    assert!(view.finished_at.is_some());
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    assert_eq!(counters.prepare.load(Ordering::SeqCst), 1);
    assert_eq!(counters.commit.load(Ordering::SeqCst), 1);

    // A second run sees a terminal job and touches neither phase nor the guard.
    let again = service.run_job(org_id, job_id, &handler).await.unwrap();
    assert_eq!(again.status.as_str(), "succeeded");
    assert_eq!(counters.prepare.load(Ordering::SeqCst), 1);
    assert_eq!(counters.commit.load(Ordering::SeqCst), 1);
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn run_job_prepare_failure_stores_the_standard_error_and_releases_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;
    let counters = Arc::new(Counters::default());
    let handler = PrepareFailHandler {
        err: OfficeError::PayloadTooLarge,
        counters: Arc::clone(&counters),
    };

    let view = service.run_job(org_id, job_id, &handler).await.unwrap();
    assert_eq!(view.status.as_str(), "failed");
    let error = view.error.unwrap();
    assert_eq!(error.code, ErrorCode::PayloadTooLarge.as_str());
    assert_eq!(error.request_id, "req-import-1");
    assert!(!error.message.is_empty());
    assert_eq!(counters.commit.load(Ordering::SeqCst), 0);
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    let stored_status: i16 =
        sqlx::query_scalar("SELECT error_status FROM office_import_jobs WHERE id = $1")
            .bind(job_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(stored_status, 413);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn panic_in_prepare_settles_failed_internal_and_releases_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let view = service
        .run_job(org_id, job_id, &PanicPrepareHandler)
        .await
        .unwrap();
    assert_eq!(view.status.as_str(), "failed");
    let error = view.error.unwrap();
    assert_eq!(error.code, ErrorCode::Internal.as_str());
    assert_eq!(error.message, "Something went wrong on our side.");
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn commit_failure_rolls_back_handler_writes_before_failing() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let view = service
        .run_job(org_id, job_id, &CommitFailHandler)
        .await
        .unwrap();
    assert_eq!(view.status.as_str(), "failed");
    assert_eq!(view.error.unwrap().code, "payload_too_large");
    let orphans: i64 =
        sqlx::query_scalar("SELECT count(*) FROM organizations WHERE name = 'Orphan'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(orphans, 0);
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_queued_releases_once_and_is_idempotent() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let cancelled = service.cancel_job(org_id, job_id).await.unwrap();
    assert_eq!(cancelled.status.as_str(), "cancelled");
    assert!(cancelled.finished_at.is_some());
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    let again = service.cancel_job(org_id, job_id).await.unwrap();
    assert_eq!(again.status.as_str(), "cancelled");
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    // Running a cancelled job invokes neither phase and releases nothing more.
    let counters = Arc::new(Counters::default());
    let handler = OkHandler {
        asset: Uuid::now_v7(),
        counters: Arc::clone(&counters),
    };
    let settled = service.run_job(org_id, job_id, &handler).await.unwrap();
    assert_eq!(settled.status.as_str(), "cancelled");
    assert_eq!(counters.prepare.load(Ordering::SeqCst), 0);
    assert_eq!(counters.commit.load(Ordering::SeqCst), 0);
    assert_eq!(guard.released(), vec![source]);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_racing_prepare_never_calls_commit_and_releases_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = Arc::new(default_service(db.pool.clone(), guard.clone()));
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let counters = Arc::new(Counters::default());
    let handler = Arc::new(BlockingPrepareHandler {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        counters: Arc::clone(&counters),
    });
    let entered = Arc::clone(&handler.entered);
    let release = Arc::clone(&handler.release);
    let running_service = Arc::clone(&service);
    let running = tokio::spawn(async move {
        running_service
            .run_job(org_id, job_id, handler.as_ref())
            .await
    });
    entered.notified().await;

    let cancelled = service.cancel_job(org_id, job_id).await.unwrap();
    assert_eq!(cancelled.status.as_str(), "cancelled");
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    release.notify_one();
    let settled = running.await.unwrap().unwrap();
    assert_eq!(settled.status.as_str(), "cancelled");
    assert_eq!(counters.prepare.load(Ordering::SeqCst), 1);
    assert_eq!(counters.commit.load(Ordering::SeqCst), 0);
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn expired_running_lease_is_recovered_and_releases_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = Arc::new(service_with_lease(
        db.pool.clone(),
        Arc::new(OfficeSemaphore::with_wait_timeout(
            4,
            Duration::from_secs(1),
        )),
        guard.clone(),
        Duration::from_secs(30),
    ));
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let handler = Arc::new(BlockingPrepareHandler {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        counters: Arc::new(Counters::default()),
    });
    let entered = Arc::clone(&handler.entered);
    let running_service = Arc::clone(&service);
    let running = tokio::spawn(async move {
        running_service
            .run_job(org_id, job_id, handler.as_ref())
            .await
    });
    entered.notified().await;

    // The worker is stuck in prepare; expire its lease and recover the job.
    sqlx::query(
        "UPDATE office_import_jobs \
         SET lease_expires_at = now() - interval '1 second' \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(job_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let recovered = service.recover_expired_running_jobs(org_id).await.unwrap();
    assert_eq!(recovered, 1);
    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "failed");
    let error = view.error.unwrap();
    assert_eq!(error.code, ErrorCode::Internal.as_str());
    assert_eq!(error.message, "Something went wrong on our side.");
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    // The stale worker settles nothing: its claim token no longer matches.
    assert_eq!(
        service.recover_expired_running_jobs(org_id).await.unwrap(),
        0
    );
    running.abort();
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn semaphore_timeout_leaves_the_job_queued_without_a_reclaim() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let semaphore = Arc::new(OfficeSemaphore::with_wait_timeout(
        1,
        Duration::from_millis(50),
    ));
    let service = service(db.pool.clone(), Arc::clone(&semaphore), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let held = semaphore.acquire().await.unwrap();
    let counters = Arc::new(Counters::default());
    let handler = OkHandler {
        asset: Uuid::now_v7(),
        counters: Arc::clone(&counters),
    };
    let err = service.run_job(org_id, job_id, &handler).await.unwrap_err();
    assert_eq!(
        err,
        OfficeError::Overloaded {
            retry_after_secs: 10
        }
    );
    assert_eq!(err.status(), 503);
    assert_eq!(err.code(), ErrorCode::Unavailable.as_str());
    assert_eq!(counters.prepare.load(Ordering::SeqCst), 0);

    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "queued");
    assert!(guard.released().is_empty());
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 0);
    drop(held);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn jobs_are_org_scoped_for_read_and_cancel() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let other_org = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    assert!(service.get_job(other_org, job_id).await.unwrap().is_none());
    let err = service.cancel_job(other_org, job_id).await.unwrap_err();
    assert_eq!(err, OfficeError::NotFound);
    assert_eq!(err.status(), 404);
    assert_eq!(err.code(), ErrorCode::NotFound.as_str());
    assert!(guard.released().is_empty());
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 0);

    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "queued");
    db.finish().await;
}

async fn assert_blob_delete_blocked(pool: &PgPool, blob_id: Uuid) {
    let err = sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(blob_id)
        .execute(pool)
        .await
        .unwrap_err();
    assert!(
        matches!(&err, sqlx::Error::Database(db) if db.code().as_deref() == Some("23503")),
        "expected FK violation, got {err:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn active_job_blocks_source_blob_delete_until_terminal() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = Arc::new(default_service(db.pool.clone(), guard.clone()));
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    // Queued: the active-source FK keeps the blob (and cancel/reclaim honest).
    assert_blob_delete_blocked(&db.pool, source).await;

    // Running: still blocked.
    let handler = Arc::new(BlockingPrepareHandler {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        counters: Arc::new(Counters::default()),
    });
    let entered = Arc::clone(&handler.entered);
    let release = Arc::clone(&handler.release);
    let running_service = Arc::clone(&service);
    let running = tokio::spawn(async move {
        running_service
            .run_job(org_id, job_id, handler.as_ref())
            .await
    });
    entered.notified().await;
    assert_blob_delete_blocked(&db.pool, source).await;

    // Terminal (cancelled): the delete goes through.
    service.cancel_job(org_id, job_id).await.unwrap();
    release.notify_one();
    let _ = running.await.unwrap().unwrap();
    let deleted = sqlx::query("DELETE FROM blobs WHERE id = $1")
        .bind(source)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn organization_delete_cascades_cleanly_with_a_queued_job() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let service = default_service(db.pool.clone(), RecordingGuard::default());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    enqueue(&service, org_id, user, source).await;

    sqlx::query("DELETE FROM organizations WHERE id = $1")
        .bind(org_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM office_import_jobs WHERE org_id = $1")
        .bind(org_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
    db.finish().await;
}

async fn expire_lease(pool: &PgPool, org_id: Uuid, job_id: Uuid) {
    sqlx::query(
        "UPDATE office_import_jobs \
         SET lease_expires_at = clock_timestamp() - interval '1 second' \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(job_id)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn expired_lease_at_settlement_refuses_commit_then_recovery_settles() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = Arc::new(default_service(db.pool.clone(), guard.clone()));
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let counters = Arc::new(Counters::default());
    let handler = Arc::new(BlockingPrepareHandler {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        counters: Arc::clone(&counters),
    });
    let entered = Arc::clone(&handler.entered);
    let release = Arc::clone(&handler.release);
    let running_service = Arc::clone(&service);
    let running = tokio::spawn(async move {
        running_service
            .run_job(org_id, job_id, handler.as_ref())
            .await
    });
    entered.notified().await;
    expire_lease(&db.pool, org_id, job_id).await;
    release.notify_one();

    let err = running.await.unwrap().unwrap_err();
    assert!(matches!(err, OfficeError::Internal(_)), "{err:?}");
    assert_eq!(err.status(), 500);
    assert_eq!(counters.commit.load(Ordering::SeqCst), 0);
    assert!(guard.released().is_empty());
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 0);
    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "running");

    // Recovery settles the abandoned claim exactly once.
    assert_eq!(
        service.recover_expired_running_jobs(org_id).await.unwrap(),
        1
    );
    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "failed");
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stale_worker_cannot_settle_after_a_reclaim() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = Arc::new(default_service(db.pool.clone(), guard.clone()));
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let stale_counters = Arc::new(Counters::default());
    let stale = Arc::new(BlockingPrepareHandler {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        counters: Arc::clone(&stale_counters),
    });
    let entered = Arc::clone(&stale.entered);
    let release = Arc::clone(&stale.release);
    let running_service = Arc::clone(&service);
    let stale_run = tokio::spawn(async move {
        running_service
            .run_job(org_id, job_id, stale.as_ref())
            .await
    });
    entered.notified().await;
    expire_lease(&db.pool, org_id, job_id).await;

    // A second worker reclaims with a fresh claim id and settles the job.
    let fresh_counters = Arc::new(Counters::default());
    let fresh = OkHandler {
        asset: Uuid::now_v7(),
        counters: Arc::clone(&fresh_counters),
    };
    let settled = service.run_job(org_id, job_id, &fresh).await.unwrap();
    assert_eq!(settled.status.as_str(), "succeeded");
    assert_eq!(guard.released(), vec![source]);

    // The stale worker finishes prepare late: its settle must change nothing.
    release.notify_one();
    let late = stale_run.await.unwrap().unwrap();
    assert_eq!(late.status.as_str(), "succeeded");
    assert_eq!(stale_counters.commit.load(Ordering::SeqCst), 0);
    assert_eq!(fresh_counters.commit.load(Ordering::SeqCst), 1);
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sync_panic_in_prepare_settles_failed_and_releases_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let guard = RecordingGuard::default();
    let service = default_service(db.pool.clone(), guard.clone());
    let source = blob(&db.pool, org_id, Some(user), "ready").await;
    let job_id = enqueue(&service, org_id, user, source).await;

    let view = service
        .run_job(org_id, job_id, &SyncPanicPrepareHandler)
        .await
        .unwrap();
    assert_eq!(view.status.as_str(), "failed");
    let error = view.error.unwrap();
    assert_eq!(error.code, ErrorCode::Internal.as_str());
    assert_eq!(error.message, "Something went wrong on our side.");
    assert_eq!(guard.released(), vec![source]);
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn queued_job_with_null_active_source_blob_violates_the_check() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    // SQL three-valued logic: NULL = source is UNKNOWN, which Postgres would accept
    // without the explicit IS NOT NULL guard the check now carries.
    let err = sqlx::query(
        "INSERT INTO office_import_jobs \
         (id, org_id, created_by, source_blob_id, format, status, request_id, active_source_blob_id) \
         VALUES ($1, $2, $3, $4, 'docx', 'queued', 'req-null-active', NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user)
    .bind(Uuid::now_v7())
    .execute(&db.pool)
    .await
    .unwrap_err();
    assert!(
        matches!(&err, sqlx::Error::Database(db) if db.code().as_deref() == Some("23514")),
        "expected check violation, got {err:?}"
    );
    db.finish().await;
}
