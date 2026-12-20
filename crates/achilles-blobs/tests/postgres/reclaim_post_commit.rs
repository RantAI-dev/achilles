//! `blob.reclaim` never deletes S3 bytes before its transaction commits: it deletes the row and
//! schedules `blob.delete_object` in the same transaction, and that job deletes the object after
//! the commit, recovering cleanly when its deletes keep failing past the retry limit.
//!
//! No two `blobs` rows share a storage key and no key is ever reused after its row is deleted,
//! so the post-commit job never re-checks `blobs` and repeating its delete is idempotent.

use achilles_blobs::{
    BLOB_DELETE_OBJECT_JOB, BLOB_RECLAIM_JOB, BlobDeleteObjectHandler, BlobReclaimHandler,
    StoreError, register_job_handlers,
};
use achilles_db::jobs::{
    DueJob, JobContext, JobRegistry, ScheduledJobHandler, recover_failed_jobs, run_due_jobs_for_org,
};

use super::*;

const BYTES: &[u8] = b"post-commit bytes stay until the delete job runs";

/// A ready blob row and its owner/viewer tuples, as `complete` leaves them, with `bytes` in the
/// store under its storage key. Returns `(blob_id, storage_key)`.
async fn insert_ready_blob(f: &Fixture, org_id: Uuid, user_id: Uuid) -> (Uuid, String) {
    let blob_id = Uuid::now_v7();
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, \
          storage_key, detected_type, uploaded_at, expires_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'x.png', $5, 'ready', $6, 'image/png', \
          now(), now() + interval '1 day')",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![7_u8; 32])
    .bind(i64::try_from(BYTES.len()).unwrap())
    .bind(user_id)
    .bind(&key)
    .execute(&f.db.pool)
    .await
    .unwrap();
    for relation in ["owner", "viewer"] {
        sqlx::query(
            "INSERT INTO permission_tuples \
               (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'blob', $3, $4, 'user', $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(blob_id)
        .bind(relation)
        .bind(user_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    }
    f.store.put(&key, BYTES, "image/png", "x.png");
    (blob_id, key)
}

/// Schedules a due `blob.reclaim` for the blob and returns the job id.
async fn schedule_due_reclaim(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> Uuid {
    let job_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO scheduled_jobs (id, org_id, kind, payload, run_at) \
         VALUES ($1, $2, $3, $4, now() - interval '1 second')",
    )
    .bind(job_id)
    .bind(org_id)
    .bind(BLOB_RECLAIM_JOB)
    .bind(serde_json::json!({ "blobId": blob_id }))
    .execute(&f.db.pool)
    .await
    .unwrap();
    job_id
}

async fn blob_status(f: &Fixture, org_id: Uuid, blob_id: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT status FROM blobs WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(blob_id)
        .fetch_optional(&f.db.pool)
        .await
        .unwrap()
}

async fn job_status_attempts(pool: &sqlx::PgPool, job_id: Uuid) -> (String, i32) {
    sqlx::query_as("SELECT status, attempts FROM scheduled_jobs WHERE id = $1")
        .bind(job_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn delete_object_jobs(
    f: &Fixture,
    org_id: Uuid,
) -> Vec<(Uuid, String, i32, serde_json::Value)> {
    sqlx::query_as(
        "SELECT id, status, attempts, payload FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = $2 ORDER BY run_at, id",
    )
    .bind(org_id)
    .bind(BLOB_DELETE_OBJECT_JOB)
    .fetch_all(&f.db.pool)
    .await
    .unwrap()
}

fn object_bytes(f: &Fixture, key: &str) -> Option<Vec<u8>> {
    f.store.object(key).map(|object| object.bytes)
}

#[tokio::test]
async fn reclaim_connection_cut_at_commit_preserves_bytes_and_allows_attach_before_retry() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let (blob_id, key) = insert_ready_blob(&f, org_id, user_id).await;
    sqlx::raw_sql(
        "CREATE TABLE reclaim_attach_probe \
           (org_id uuid NOT NULL, blob_id uuid NOT NULL, \
            FOREIGN KEY (org_id, blob_id) REFERENCES blobs (org_id, id) ON DELETE NO ACTION)",
    )
    .execute(&f.db.pool)
    .await
    .unwrap();
    let job_id = schedule_due_reclaim(&f, org_id, blob_id).await;

    // Run the reclaim in a transaction that claims the job row, then cut its connection before
    // the commit: the row delete and the scheduled object delete must both roll back.
    let handler = BlobReclaimHandler::new();
    let mut tx = f.db.pool.begin().await.unwrap();
    let claimed: (Uuid, serde_json::Value, i64, i64, i32) = sqlx::query_as(
        "SELECT id, payload, trunc(extract(epoch FROM run_at) * 1000)::bigint, \
                trunc(extract(epoch FROM now()) * 1000)::bigint, pg_backend_pid()::int \
         FROM scheduled_jobs WHERE id = $1 FOR UPDATE",
    )
    .bind(job_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let job = DueJob {
        id: claimed.0,
        org_id,
        kind: BLOB_RECLAIM_JOB.to_owned(),
        dedupe_key: None,
        payload: claimed.1,
        run_at_ms: claimed.2,
        attempts: 0,
    };
    handler
        .run(&mut tx, &job, &JobContext { now_ms: claimed.3 })
        .await
        .unwrap();
    sqlx::query("SELECT pg_terminate_backend($1)")
        .bind(claimed.4)
        .execute(&f.db.pool)
        .await
        .unwrap();
    let commit = tx.commit().await;
    assert!(
        commit.is_err(),
        "the cut connection cannot commit: {commit:?}"
    );

    assert_eq!(
        blob_status(&f, org_id, blob_id).await.as_deref(),
        Some("ready")
    );
    assert_eq!(object_bytes(&f, &key).as_deref(), Some(BYTES));
    assert!(
        delete_object_jobs(&f, org_id).await.is_empty(),
        "no object delete was scheduled by the rolled-back reclaim"
    );

    // An attach lands before the retry, so the retry keeps the blob and its bytes.
    sqlx::query("INSERT INTO reclaim_attach_probe (org_id, blob_id) VALUES ($1, $2)")
        .bind(org_id)
        .bind(blob_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
    let registry = register_job_handlers(JobRegistry::new(), f.store.clone()).unwrap();
    run_due_jobs_for_org(&f.db.pool, &registry, org_id, None, 60, 20)
        .await
        .unwrap();

    assert_eq!(job_status_attempts(&f.db.pool, job_id).await.0, "completed");
    assert_eq!(
        blob_status(&f, org_id, blob_id).await.as_deref(),
        Some("ready")
    );
    assert_eq!(object_bytes(&f, &key).as_deref(), Some(BYTES));
    assert!(
        delete_object_jobs(&f, org_id).await.is_empty(),
        "a kept blob schedules no object delete"
    );
    f.finish().await;
}

#[tokio::test]
async fn object_delete_failing_past_max_attempts_is_recovered_cleanly() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let (blob_id, key) = insert_ready_blob(&f, org_id, user_id).await;
    let reclaim_job_id = schedule_due_reclaim(&f, org_id, blob_id).await;
    f.store.state.lock().unwrap().fail_delete = Some(StoreError::Upstream("s3 down".to_owned()));
    let registry = register_job_handlers(JobRegistry::new(), f.store.clone()).unwrap();

    run_due_jobs_for_org(&f.db.pool, &registry, org_id, None, 0, 10)
        .await
        .unwrap();
    assert_eq!(
        blob_status(&f, org_id, blob_id).await,
        None,
        "the row is gone"
    );
    assert_eq!(
        job_status_attempts(&f.db.pool, reclaim_job_id).await.0,
        "completed"
    );
    let jobs = delete_object_jobs(&f, org_id).await;
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    let (delete_job_id, status, attempts, _) = jobs[0].clone();
    assert_eq!((status.as_str(), attempts), ("pending", 1));
    assert_eq!(object_bytes(&f, &key).as_deref(), Some(BYTES));

    // Nine more attempts exhaust the retries: each run advances past the backoff the previous
    // run's advance set.
    let mut advance_secs: i64 = 0;
    for _ in 0..9 {
        advance_secs += 120;
        run_due_jobs_for_org(&f.db.pool, &registry, org_id, None, advance_secs, 10)
            .await
            .unwrap();
    }
    assert_eq!(
        job_status_attempts(&f.db.pool, delete_job_id).await,
        ("failed".to_owned(), 10)
    );
    assert_eq!(object_bytes(&f, &key).as_deref(), Some(BYTES));

    // Recovery runs the failed row again while the store is still down, then, once it is back,
    // deletes the object.
    let (_shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    for expected_attempts in [11, 12] {
        sqlx::query(
            "UPDATE scheduled_jobs SET updated_at = now() - interval '20 minutes' WHERE id = $1",
        )
        .bind(delete_job_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
        recover_failed_jobs(&f.db.pool, &registry, &shutdown_rx)
            .await
            .unwrap();
        assert_eq!(
            job_status_attempts(&f.db.pool, delete_job_id).await,
            ("failed".to_owned(), expected_attempts)
        );
        assert_eq!(object_bytes(&f, &key).as_deref(), Some(BYTES));
    }

    f.store.state.lock().unwrap().fail_delete = None;
    sqlx::query(
        "UPDATE scheduled_jobs SET updated_at = now() - interval '20 minutes' WHERE id = $1",
    )
    .bind(delete_job_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    let report = recover_failed_jobs(&f.db.pool, &registry, &shutdown_rx)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        job_status_attempts(&f.db.pool, delete_job_id).await.0,
        "completed"
    );
    assert_eq!(
        object_bytes(&f, &key),
        None,
        "the object is finally deleted"
    );
    f.finish().await;
}

#[tokio::test]
async fn pending_blob_reclaim_deletes_staging_key_post_commit() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let user_id = f.create_user(org_id, "member").await;
    let blob_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, \
          storage_key, detected_type, uploaded_at, expires_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'x.png', $5, 'pending', NULL, 'image/png', \
          NULL, now() + interval '1 day')",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![7_u8; 32])
    .bind(i64::try_from(BYTES.len()).unwrap())
    .bind(user_id)
    .execute(&f.db.pool)
    .await
    .unwrap();
    let key = staging_key(org_id, blob_id);
    f.store.put(&key, BYTES, "image/png", "x.png");
    schedule_due_reclaim(&f, org_id, blob_id).await;
    let registry = register_job_handlers(JobRegistry::new(), f.store.clone()).unwrap();

    run_due_jobs_for_org(&f.db.pool, &registry, org_id, Some(BLOB_RECLAIM_JOB), 0, 10)
        .await
        .unwrap();
    assert_eq!(
        blob_status(&f, org_id, blob_id).await,
        None,
        "the row is gone"
    );
    assert_eq!(
        object_bytes(&f, &key).as_deref(),
        Some(BYTES),
        "the staging object stays until the post-commit delete runs"
    );
    let jobs = delete_object_jobs(&f, org_id).await;
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!((jobs[0].1.as_str(), jobs[0].2), ("pending", 0));
    assert_eq!(jobs[0].3, serde_json::json!({ "storageKey": key }));

    run_due_jobs_for_org(
        &f.db.pool,
        &registry,
        org_id,
        Some(BLOB_DELETE_OBJECT_JOB),
        60,
        10,
    )
    .await
    .unwrap();
    assert_eq!(
        object_bytes(&f, &key),
        None,
        "the staging object is deleted"
    );
    f.finish().await;
}

#[tokio::test]
async fn blob_delete_object_is_repeatable_when_object_already_missing() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Org").await;
    let blob_id = Uuid::now_v7();
    let key = format!("blobs/{org_id}/{blob_id}/attempt");
    f.store.put(&key, BYTES, "image/png", "x.png");
    let handler = BlobDeleteObjectHandler::new(f.store.clone());
    let job = DueJob {
        id: Uuid::now_v7(),
        org_id,
        kind: BLOB_DELETE_OBJECT_JOB.to_owned(),
        dedupe_key: None,
        payload: serde_json::json!({ "storageKey": key }),
        run_at_ms: 0,
        attempts: 0,
    };
    let ctx = JobContext { now_ms: 0 };
    let mut conn = f.db.pool.acquire().await.unwrap();
    handler.run(&mut *conn, &job, &ctx).await.unwrap();
    assert_eq!(
        object_bytes(&f, &key),
        None,
        "the first run deletes the object"
    );
    handler.run(&mut *conn, &job, &ctx).await.unwrap();
    drop(conn);
    f.finish().await;
}
