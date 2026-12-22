#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A `blob.reclaim` for a blob that still has an upload reservation must
//! not take the org's `workspace_org_storage` row lock.
//! With `PgBlobQuotaGuard` it returns `Ok` at once, keeping the blob row, its object and its
//! reservation; once the reservation is gone (what `prune_expired` does), the next reclaim
//! deletes the blob. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobDeleteObjectHandler, BlobReclaimHandler,
    BoxFuture, ObjectStore, StoreError, VerifiedObject, staging_key,
};
use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_db::jobs::{
    DueJob, JobContext, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};
use achilles_workspace::storage::{Contributors, PgBlobQuotaGuard};
use pg::TestDb;
use sqlx::PgConnection;
use uuid::Uuid;

const SIZE: i64 = 4096;

/// An in-memory `ObjectStore` holding just enough for the reclaim handler's delete.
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

async fn blob_count(pool: &sqlx::PgPool, org: Uuid, blob: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(blob)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn reservation_count(pool: &sqlx::PgPool, org: Uuid, blob: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Runs one reclaim job in its own transaction, then drains the post-commit
/// `blob.delete_object` jobs it scheduled, failing the test if the reclaim waits on the org
/// row lock another connection holds.
async fn run_reclaim(
    db: &TestDb,
    handler: &BlobReclaimHandler,
    store: &Arc<MemStore>,
    org: Uuid,
    blob: Uuid,
) {
    let job = DueJob {
        id: Uuid::now_v7(),
        org_id: org,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: serde_json::json!({ "blobId": blob }),
        run_at_ms: 0,
        attempts: 0,
    };
    let mut tx = db.pool.begin().await.unwrap();
    let outcome = tokio::time::timeout(
        Duration::from_secs(10),
        handler.run(&mut tx, &job, &JobContext { now_ms: 0 }),
    )
    .await;
    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(err)) => panic!("reclaim failed: {err:?}"),
        Err(_elapsed) => {
            panic!("reclaim hung on the workspace_org_storage row lock held by another connection")
        }
    }
    tx.commit().await.unwrap();
    let registry = JobRegistry::new()
        .register(Arc::new(BlobDeleteObjectHandler::new(store.clone())))
        .unwrap();
    run_due_jobs_for_org(
        &db.pool,
        &registry,
        org,
        Some(BLOB_DELETE_OBJECT_JOB),
        0,
        10,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn reclaim_of_a_reserved_blob_takes_no_org_lock_and_keeps_everything() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Reclaim Org')")
        .bind(org)
        .execute(&db.pool)
        .await
        .unwrap();
    let blob = Uuid::now_v7();
    let key = format!("blobs/{org}/{blob}");
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
         storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'ready', $5, \
          now() + interval '1 hour', now())",
    )
    .bind(blob)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(SIZE)
    .bind(&key)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2)")
        .bind(org)
        .bind(SIZE)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(blob)
    .bind(SIZE)
    .execute(&db.pool)
    .await
    .unwrap();

    let store = Arc::new(MemStore::default());
    store.put(&key, b"object-bytes");
    let contributors: Contributors =
        Arc::from(Vec::<Arc<dyn StorageQuotaContributor<PgConnection>>>::new());
    let guard = PgBlobQuotaGuard::new(u64::MAX, contributors);
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(guard));

    // Another connection holds the org row FOR UPDATE: the reclaim must not wait for it.
    let mut holder = db.pool.begin().await.unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    run_reclaim(&db, &handler, &store, org, blob).await;
    assert_eq!(
        blob_count(&db.pool, org, blob).await,
        1,
        "the blob row stays"
    );
    assert!(store.has(&key), "the object stays");
    assert_eq!(
        reservation_count(&db.pool, org, blob).await,
        1,
        "the reservation stays for prune_expired to remove"
    );
    holder.rollback().await.unwrap();

    // The reservation is gone, as after a prune: the next reclaim deletes row and object.
    sqlx::query("DELETE FROM workspace_upload_reservations WHERE org_id = $1 AND blob_id = $2")
        .bind(org)
        .bind(blob)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE workspace_org_storage SET reserved_bytes = 0 WHERE org_id = $1")
        .bind(org)
        .execute(&db.pool)
        .await
        .unwrap();
    run_reclaim(&db, &handler, &store, org, blob).await;
    assert_eq!(
        blob_count(&db.pool, org, blob).await,
        0,
        "the blob row is deleted"
    );
    assert!(!store.has(&key), "the object is deleted");

    db.finish().await;
}

#[tokio::test]
async fn reclaim_of_a_pending_blob_deletes_its_staged_object() {
    let db = TestDb::new().await;
    let org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Reclaim Org')")
        .bind(org)
        .execute(&db.pool)
        .await
        .unwrap();
    let blob = Uuid::now_v7();
    // A pending blob whose client sent its PUT but never called complete: no
    // `storage_key` yet, and no upload reservation.
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
         storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'pending', NULL, \
          now() + interval '1 hour', NULL)",
    )
    .bind(blob)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(SIZE)
    .execute(&db.pool)
    .await
    .unwrap();

    let store = Arc::new(MemStore::default());
    let key = staging_key(org, blob);
    store.put(&key, b"staged-bytes");
    let contributors: Contributors =
        Arc::from(Vec::<Arc<dyn StorageQuotaContributor<PgConnection>>>::new());
    let guard = PgBlobQuotaGuard::new(u64::MAX, contributors);
    let handler = BlobReclaimHandler::new().with_quota_guard(Arc::new(guard));

    run_reclaim(&db, &handler, &store, org, blob).await;

    assert_eq!(
        blob_count(&db.pool, org, blob).await,
        0,
        "the blob row is deleted"
    );
    assert!(!store.has(&key), "the staged object is deleted");

    db.finish().await;
}
