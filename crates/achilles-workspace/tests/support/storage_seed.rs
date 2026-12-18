#![allow(clippy::unwrap_used, reason = "tests")]
//! Seed rows for the org storage read tests: `storage_read_pg.rs` (workspace) and
//! `workspace_storage_read_pg.rs` (server) both include this file by path, so each test target
//! compiles its own copy of these two helpers.

use sqlx::PgPool;
use uuid::Uuid;

/// Sets the org's ledger counters to the given values, creating the row when absent.
pub async fn seed_ledger(pool: &PgPool, org: Uuid, active: i64, trashed: i64, reserved: i64) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, active_blob_bytes, trashed_blob_bytes, reserved_bytes) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes, \
         trashed_blob_bytes = EXCLUDED.trashed_blob_bytes, reserved_bytes = EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(active)
    .bind(trashed)
    .bind(reserved)
    .execute(pool)
    .await
    .unwrap();
}

/// Inserts a `ready` blob uploaded by `by`, with a one-hour expiry, and returns its id.
pub async fn ready_blob(pool: &PgPool, org: Uuid, by: Uuid, size: i64, content_type: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, $5, 'photo.jpg', $6, 'ready', $7, $8, \
          now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(content_type)
    .bind(by)
    .bind(format!("blobs/{org}/{id}"))
    .bind(Some(content_type))
    .execute(pool)
    .await
    .unwrap();
    id
}
