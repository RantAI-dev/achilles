#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! W4-2c slice A, Behaviour 7 for a `pending` blob: the protected storage tests cover only `ready`
//! blobs. A pending blob whose own `expires_at` has passed is reclaimed when its reservation
//! expires, and a pending blob still inside its own expiry is left alone, because its upload may
//! still finish. Also covers a drifted `reserved_bytes` below the reservations being removed:
//! the subtraction clamps at zero instead of failing the `>= 0` check. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::BlobQuotaGuard;
use achilles_workspace::storage::{
    Contributors, PgBlobQuotaGuard, PruneOutcome, prune_expired, prune_expired_committed,
};
use sqlx::PgPool;
use uuid::Uuid;

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Prune Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// A `pending` blob of `size` bytes whose own `expires_at` is `expires_in_secs` from now.
async fn pending_blob(pool: &PgPool, org: Uuid, size: i64, expires_in_secs: f64) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'pending', NULL, \
         now() + $5 * interval '1 second', NULL)",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(expires_in_secs)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// A reservation of `blob` that expired a minute ago, counted in the org's `reserved_bytes`.
async fn expired_reservation(pool: &PgPool, org: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() - interval '60 seconds')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

/// Runs the prune the way its caller does: the org row locked in the caller's transaction first.
async fn prune(pool: &PgPool, org: Uuid) -> PruneOutcome {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let outcome = prune_expired(&mut tx, org).await.unwrap();
    tx.commit().await.unwrap();
    outcome
}

/// Whether `blob` has a `blob.reclaim` job in `org`.
async fn reclaim_scheduled(pool: &PgPool, org: Uuid, blob: Uuid) -> bool {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(org)
    .bind(blob.to_string())
    .fetch_one(pool)
    .await
    .unwrap();
    count == 1
}

#[tokio::test]
async fn a_pending_blob_past_its_own_expiry_is_reclaimed_with_its_reservation() {
    let db = pg::TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    // The blob's own expiry is an hour ago: the upload will never finish.
    let abandoned = pending_blob(pool, org, 100, -3_600.0).await;
    expired_reservation(pool, org, abandoned, 100).await;

    let outcome = prune(pool, org).await;

    assert_eq!(outcome.released_bytes, 100);
    assert_eq!(outcome.blob_ids, vec![abandoned]);
    assert!(reclaim_scheduled(pool, org, abandoned).await);
    db.finish().await;
}

#[tokio::test]
async fn a_pending_blob_inside_its_own_expiry_releases_its_bytes_but_is_not_reclaimed() {
    let db = pg::TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    // The reservation expired, but the blob's upload window is open: it may still complete.
    let uploading = pending_blob(pool, org, 100, 3_600.0).await;
    expired_reservation(pool, org, uploading, 100).await;

    let outcome = prune(pool, org).await;

    assert_eq!(outcome.released_bytes, 100);
    assert!(outcome.blob_ids.is_empty(), "{:?}", outcome.blob_ids);
    assert!(!reclaim_scheduled(pool, org, uploading).await);
    db.finish().await;
}

/// A reservation of `blob` that the org's `reserved_bytes` does not count: the drifted ledger
/// these tests repair by removing the reservation. The org row is created at zero.
async fn uncounted_reservation(
    pool: &PgPool,
    org: Uuid,
    blob: Uuid,
    size: i64,
    expires_in_secs: f64,
) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + $4 * interval '1 second')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .bind(expires_in_secs)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, 0) \
         ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
}

async fn reserved_bytes(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT reserved_bytes FROM workspace_org_storage WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn reservation_count(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn prune_expired_clamps_a_drifted_reserved_bytes_at_zero() {
    let db = pg::TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let blob = pending_blob(pool, org, 100, -3_600.0).await;
    // Drifted: an expired 100-byte reservation over a zero counter. The plain subtraction
    // would fail the `reserved_bytes >= 0` check (23514) and could never be repaired.
    uncounted_reservation(pool, org, blob, 100, -60.0).await;
    assert_eq!(reserved_bytes(pool, org).await, 0);

    let outcome = prune(pool, org).await;

    assert_eq!(outcome.released_bytes, 100);
    assert_eq!(reservation_count(pool, org).await, 0);
    assert_eq!(reserved_bytes(pool, org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn release_clamps_a_drifted_reserved_bytes_at_zero() {
    let db = pg::TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let blob = pending_blob(pool, org, 100, 3_600.0).await;
    // Drifted the same way, but the reservation is live and release, not prune, removes it.
    uncounted_reservation(pool, org, blob, 100, 3_600.0).await;
    assert_eq!(reserved_bytes(pool, org).await, 0);

    let contributors: Contributors = Arc::from(Vec::new());
    let guard = PgBlobQuotaGuard::new(1_000_000, contributors);
    let mut tx = pool.begin().await.unwrap();
    guard.release(&mut tx, org, blob).await.unwrap();
    tx.commit().await.unwrap();

    assert_eq!(reservation_count(pool, org).await, 0);
    assert_eq!(reserved_bytes(pool, org).await, 0);
    db.finish().await;
}

#[tokio::test]
async fn prune_expired_committed_waits_for_the_organization_before_the_storage_row() {
    let db = pg::TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    sqlx::query("INSERT INTO workspace_org_storage (org_id) VALUES ($1)")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();

    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR UPDATE")
        .bind(org)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let prune_pool = db.pool.clone();
    let prune = tokio::spawn(async move { prune_expired_committed(&prune_pool, org).await });
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        !prune.is_finished(),
        "the prune should wait on the organization lock"
    );

    // While the prune waits it holds no ledger lock yet: a third connection
    // takes the storage row NOWAIT.
    let mut third = pool.begin().await.unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE NOWAIT")
        .bind(org)
        .fetch_one(&mut *third)
        .await
        .unwrap();
    third.rollback().await.unwrap();

    holder.rollback().await.unwrap();
    let outcome = prune.await.unwrap().unwrap();
    assert_eq!(outcome, PruneOutcome::default());
    db.finish().await;
}
