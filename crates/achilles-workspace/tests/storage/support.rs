//! Fixtures of the storage acceptance tests: an org with a member, assets and blobs in each state,
//! reservations and refs rows written by plain SQL (so a test sets up its state without calling the
//! code under test), snapshot pins for the reclaim rules, a fixed quota contributor, and SQL readers
//! of the ledger. Written by slice A's test author before the build; do not edit to make a test pass.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::workspace_hooks::{BoxFuture, StorageHookError, StorageQuotaContributor};
use achilles_workspace::storage::Contributors;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

pub use crate::pg::TestDb;

/// The reservation lifetime the guard tests pass to `reserve`: one hour.
pub const TTL: Duration = Duration::from_secs(3600);

/// A new organization.
pub async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Storage Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// An active member of `org`, the owner of the test assets.
pub async fn member(pool: &PgPool, org: Uuid) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Storage Member', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    user
}

/// A live Workspace asset of `kind` owned by `owner`.
pub async fn asset(pool: &PgPool, org: Uuid, owner: Uuid, kind: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Storage asset', $4)",
    )
    .bind(id)
    .bind(org)
    .bind(kind)
    .bind(owner)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// A `ready` blob of `size` bytes.
pub async fn ready_blob(pool: &PgPool, org: Uuid, size: i64) -> Uuid {
    insert_blob(pool, org, size, "ready").await
}

/// A `pending` blob of `size` bytes: no storage key and no upload time yet.
pub async fn pending_blob(pool: &PgPool, org: Uuid, size: i64) -> Uuid {
    insert_blob(pool, org, size, "pending").await
}

async fn insert_blob(pool: &PgPool, org: Uuid, size: i64, status: &str) -> Uuid {
    let id = Uuid::now_v7();
    let (key, uploaded) = if status == "ready" {
        (Some(format!("blobs/{org}/{id}")), true)
    } else {
        (None, false)
    };
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', $5, $6, now() + interval '1 hour', \
         CASE WHEN $7 THEN now() ELSE NULL END)",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(status)
    .bind(key)
    .bind(uploaded)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Writes a reservation of `blob` that expires `expires_in_secs` from now (negative: already
/// expired), and adds its size to the org's `reserved_bytes`, as the guard would.
pub async fn reservation(pool: &PgPool, org: Uuid, blob: Uuid, size: i64, expires_in_secs: f64) {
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

/// Writes a `workspace_blob_refs` row as the ledger would hold it.
pub async fn refs_row(pool: &PgPool, org: Uuid, blob: Uuid, size: i64, live: i32, trashed: i32) {
    sqlx::query(
        "INSERT INTO workspace_blob_refs (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .bind(live)
    .bind(trashed)
    .execute(pool)
    .await
    .unwrap();
}

/// Pins `blob` to a new working snapshot of `asset`, as a CRDT compaction does.
pub async fn snapshot_pin(pool: &PgPool, org: Uuid, asset: Uuid, blob: Uuid) {
    let snapshot = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, kind, name, \
         size_bytes, sha256, compression, storage_backend, storage_key) \
         VALUES ($1, $2, $3, 1, 0, 'working', NULL, 10, $4, 'zstd', 'pg', NULL)",
    )
    .bind(snapshot)
    .bind(org)
    .bind(asset)
    .bind(vec![0_u8; 32])
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_snapshot_blob_pins (id, org_id, asset_id, snapshot_id, blob_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(snapshot)
    .bind(blob)
    .execute(pool)
    .await
    .unwrap();
}

/// Creates the org's `workspace_org_storage` row when absent and locks it `FOR UPDATE` on `conn`,
/// the way the ledger's callers do. Plain SQL, so a test's setup does not depend on the code under test.
pub async fn lock_row(conn: &mut PgConnection, org: Uuid) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org)
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
}

/// Takes the org's `workspace_org_storage` row `FOR UPDATE` in a transaction the caller keeps open,
/// as another request would.
pub async fn hold_org_row(pool: &PgPool, org: Uuid) -> Transaction<'static, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    lock_row(&mut tx, org).await;
    tx
}

/// Sets the org's counters to the given values, creating the row when absent.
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

/// The org's counters as `(active_blob_bytes, trashed_blob_bytes, reserved_bytes)`; zeros when the
/// org has no row.
pub async fn ledger(pool: &PgPool, org: Uuid) -> (i64, i64, i64) {
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org)
    .fetch_optional(pool)
    .await
    .unwrap();
    row.unwrap_or((0, 0, 0))
}

/// Whether the org has a `workspace_org_storage` row.
pub async fn ledger_row_exists(pool: &PgPool, org: Uuid) -> bool {
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_org_storage WHERE org_id = $1")
            .bind(org)
            .fetch_one(pool)
            .await
            .unwrap();
    count == 1
}

/// The refs row of `blob` as `(size_bytes, live_ref_count, trashed_ref_count)`, or `None`.
pub async fn refs(pool: &PgPool, org: Uuid, blob: Uuid) -> Option<(i64, i32, i32)> {
    sqlx::query_as(
        "SELECT size_bytes, live_ref_count, trashed_ref_count \
         FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org)
    .bind(blob)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// The reservations of `org` as `(blob_id, size_bytes)`, in blob order.
pub async fn reservations(pool: &PgPool, org: Uuid) -> Vec<(Uuid, i64)> {
    sqlx::query_as(
        "SELECT blob_id, size_bytes FROM workspace_upload_reservations \
         WHERE org_id = $1 ORDER BY blob_id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The `blob.reclaim` jobs of `org`, as the blob ids they name, in order.
pub async fn reclaim_jobs(pool: &PgPool, org: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT payload->>'blobId' FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' ORDER BY payload->>'blobId'",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Awaits a spawned task and resumes its panic, so a test fails with the task's own message.
pub async fn join<T>(handle: tokio::task::JoinHandle<T>) -> T {
    match handle.await {
        Ok(value) => value,
        Err(err) if err.is_panic() => std::panic::resume_unwind(err.into_panic()),
        Err(err) => panic!("task did not finish: {err}"),
    }
}

/// A quota contributor that reports `bytes` for every org.
pub struct FixedContributor(pub u64);

impl StorageQuotaContributor<PgConnection> for FixedContributor {
    fn name(&self) -> &'static str {
        "fixed"
    }

    fn used_bytes<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async move { Ok(self.0) })
    }
}

/// The contributors list with one [`FixedContributor`] of `bytes`.
pub fn contributors(bytes: u64) -> Contributors {
    let one: Arc<dyn StorageQuotaContributor<PgConnection>> = Arc::new(FixedContributor(bytes));
    Arc::from(vec![one])
}

/// An empty contributors list: the boot state before CRDT boot wiring.
pub fn no_contributors() -> Contributors {
    Arc::from(Vec::new())
}
