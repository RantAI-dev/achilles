#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `office_import_jobs` against PostgreSQL: enqueue, run, fail, cancel, the cancel/finish
//! race, semaphore refusal, and org scoping. The source reservation release is the no-op
//! guard here; what is proven is that exactly one `blob.reclaim` is scheduled, in the same
//! settlement, by whichever transaction moves the job terminal first. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::NoQuota;
use achilles_core::error_codes::ErrorCode;
use achilles_db::BoxFuture;
use achilles_office::OfficeError;
use achilles_office::format::OfficeFormat;
use achilles_office::jobs::{OfficeImportHandler, OfficeImportJob, OfficeImportService};
use achilles_office::semaphore::OfficeSemaphore;
use pg::TestDb;
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

struct FixedHandler {
    outcome: Result<Option<Uuid>, OfficeError>,
}

impl OfficeImportHandler for FixedHandler {
    fn handle<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<Option<Uuid>, OfficeError>> {
        Box::pin(async move { self.outcome.clone() })
    }
}

struct BlockingHandler {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

impl OfficeImportHandler for BlockingHandler {
    fn handle<'a>(
        &'a self,
        _job: &'a OfficeImportJob,
    ) -> BoxFuture<'a, Result<Option<Uuid>, OfficeError>> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            Ok(None)
        })
    }
}

fn service(pool: PgPool, semaphore: Arc<OfficeSemaphore>) -> OfficeImportService {
    OfficeImportService::new(pool, semaphore, Arc::new(NoQuota))
}

fn default_service(pool: PgPool) -> OfficeImportService {
    service(
        pool,
        Arc::new(OfficeSemaphore::with_wait_timeout(
            4,
            Duration::from_secs(1),
        )),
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
    let service = default_service(db.pool.clone());
    let source = Uuid::now_v7();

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
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn run_job_success_settles_and_schedules_one_reclaim() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let service = Arc::new(default_service(db.pool.clone()));
    let source = Uuid::now_v7();
    let job_id = enqueue(&service, org_id, user, source).await;
    let asset = Uuid::now_v7();

    let view = service
        .run_job(
            org_id,
            job_id,
            &FixedHandler {
                outcome: Ok(Some(asset)),
            },
        )
        .await
        .unwrap();
    assert_eq!(view.status.as_str(), "succeeded");
    assert_eq!(view.result_asset_id, Some(asset));
    assert_eq!(view.error, None);
    assert!(view.started_at.is_some());
    assert!(view.finished_at.is_some());
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    // A second run sees a terminal job, does not rerun the handler, and schedules nothing.
    let again = service
        .run_job(
            org_id,
            job_id,
            &FixedHandler {
                outcome: Err(OfficeError::PayloadTooLarge),
            },
        )
        .await
        .unwrap();
    assert_eq!(again.status.as_str(), "succeeded");
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn run_job_failure_stores_the_standard_error_and_schedules_one_reclaim() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let service = default_service(db.pool.clone());
    let source = Uuid::now_v7();
    let job_id = enqueue(&service, org_id, user, source).await;

    let view = service
        .run_job(
            org_id,
            job_id,
            &FixedHandler {
                outcome: Err(OfficeError::PayloadTooLarge),
            },
        )
        .await
        .unwrap();
    assert_eq!(view.status.as_str(), "failed");
    let error = view.error.unwrap();
    assert_eq!(error.code, ErrorCode::PayloadTooLarge.as_str());
    assert_eq!(error.request_id, "req-import-1");
    assert!(!error.message.is_empty());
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
async fn cancel_queued_releases_once_and_is_idempotent() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let service = default_service(db.pool.clone());
    let source = Uuid::now_v7();
    let job_id = enqueue(&service, org_id, user, source).await;

    let cancelled = service.cancel_job(org_id, job_id).await.unwrap();
    assert_eq!(cancelled.status.as_str(), "cancelled");
    assert!(cancelled.finished_at.is_some());
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    let again = service.cancel_job(org_id, job_id).await.unwrap();
    assert_eq!(again.status.as_str(), "cancelled");
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    // Running a cancelled job never invokes the handler and releases nothing more.
    let settled = service
        .run_job(
            org_id,
            job_id,
            &FixedHandler {
                outcome: Err(OfficeError::PayloadTooLarge),
            },
        )
        .await
        .unwrap();
    assert_eq!(settled.status.as_str(), "cancelled");
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_racing_a_running_handler_releases_exactly_once() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let service = Arc::new(default_service(db.pool.clone()));
    let source = Uuid::now_v7();
    let job_id = enqueue(&service, org_id, user, source).await;

    let handler = Arc::new(BlockingHandler {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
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
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);

    release.notify_one();
    let settled = running.await.unwrap().unwrap();
    assert_eq!(settled.status.as_str(), "cancelled");
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 1);
    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn semaphore_timeout_leaves_the_job_queued_without_a_reclaim() {
    let db = TestDb::new().await;
    let org_id = org(&db.pool).await;
    let user = person(&db.pool).await;
    let semaphore = Arc::new(OfficeSemaphore::with_wait_timeout(
        1,
        Duration::from_millis(50),
    ));
    let service = service(db.pool.clone(), Arc::clone(&semaphore));
    let source = Uuid::now_v7();
    let job_id = enqueue(&service, org_id, user, source).await;

    let held = semaphore.acquire().await.unwrap();
    let err = service
        .run_job(org_id, job_id, &FixedHandler { outcome: Ok(None) })
        .await
        .unwrap_err();
    assert_eq!(
        err,
        OfficeError::Overloaded {
            retry_after_secs: 10
        }
    );
    assert_eq!(err.status(), 503);
    assert_eq!(err.code(), ErrorCode::Unavailable.as_str());

    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "queued");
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
    let service = default_service(db.pool.clone());
    let source = Uuid::now_v7();
    let job_id = enqueue(&service, org_id, user, source).await;

    assert!(service.get_job(other_org, job_id).await.unwrap().is_none());
    let err = service.cancel_job(other_org, job_id).await.unwrap_err();
    assert_eq!(err, OfficeError::NotFound);
    assert_eq!(err.status(), 404);
    assert_eq!(err.code(), ErrorCode::NotFound.as_str());
    assert_eq!(reclaim_count(&db.pool, org_id, source).await, 0);

    let view = service.get_job(org_id, job_id).await.unwrap().unwrap();
    assert_eq!(view.status.as_str(), "queued");
    db.finish().await;
}
