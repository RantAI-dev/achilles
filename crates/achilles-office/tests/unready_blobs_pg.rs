#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! An office import refuses a source blob that is not `ready`, one uploaded in parts included.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "../../achilles-blobs/tests/support/unready.rs"]
mod unready;

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::{BlobError, BlobQuotaGuard, BoxFuture};
use achilles_office::OfficeError;
use achilles_office::format::OfficeFormat;
use achilles_office::jobs::OfficeImportService;
use achilles_office::semaphore::OfficeSemaphore;
use pg::TestDb;
use sqlx::PgConnection;
use uuid::Uuid;

use unready::{Unready, unready_blob};

struct NoQuota;

impl BlobQuotaGuard for NoQuota {
    fn reserve<'a>(
        &'a self,
        _: &'a mut PgConnection,
        _: Uuid,
        _: Uuid,
        _: i64,
        _: Duration,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn release<'a>(
        &'a self,
        _: &'a mut PgConnection,
        _: Uuid,
        _: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }

    fn extend<'a>(
        &'a self,
        _: &'a mut PgConnection,
        _: Uuid,
        _: Uuid,
    ) -> BoxFuture<'a, Result<(), BlobError>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn an_import_refuses_every_unready_blob() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let (org, user) = (Uuid::now_v7(), Uuid::now_v7());
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Parts Org')")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Importer', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    let service = OfficeImportService::new(
        pool.clone(),
        Arc::new(OfficeSemaphore::new(1)),
        Arc::new(NoQuota),
        Duration::from_secs(60),
    );

    for kind in Unready::ALL {
        let source = unready_blob(&pool, org, user, kind).await;
        let queued = service
            .enqueue_job(org, user, source, OfficeFormat::Docx, None, "request-1")
            .await;
        assert!(
            matches!(queued, Err(OfficeError::Conflict)),
            "{kind:?}: {queued:?}"
        );
    }

    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM office_import_jobs")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(jobs, 0);
    db.finish().await;
}
