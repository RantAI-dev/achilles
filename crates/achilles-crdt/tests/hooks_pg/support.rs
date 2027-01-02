//! Plain-SQL fixtures and waiters shared by the `hooks_pg` test modules.
//!
//! No `CrdtStore`, `test_support`, `yrs`, or `zstd` is used anywhere in this target.

use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_blobs::{BLOB_RECLAIM_GRACE_SECS, BLOB_RECLAIM_JOB, BlobReclaimHandler};
use achilles_db::jobs::{JobRegistry, RunReport, run_due_jobs_for_org};
use sha2::{Digest, Sha256};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::time::sleep;
use uuid::Uuid;

pub use crate::pg::TestDb;

/// A pool of its own on `db` with named connections so `pg_stat_activity` / `pg_locks` can
/// inspect a specific backend without racing other connections.
pub async fn server_pool(db: &TestDb, application_name: &str, max_connections: u32) -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url)
        .expect("TEST_DATABASE_URL parses")
        .database(db.db_name())
        .application_name(application_name)
        .options([("synchronous_commit", "off")]);
    PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(options)
        .await
        .expect("connect to test database pool")
}

/// Polls `pg_stat_activity` until a backend with `application_name` waits on a lock.
/// Returns its pid. Fails after 5 s.
pub async fn wait_for_app_lock_wait(pool: &PgPool, application_name: &str) -> i32 {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let pid: Option<i32> = sqlx::query_scalar(
            "SELECT pid FROM pg_stat_activity \
             WHERE datname = current_database() AND application_name = $1 \
               AND wait_event_type = 'Lock' \
             LIMIT 1",
        )
        .bind(application_name)
        .fetch_optional(pool)
        .await
        .unwrap();
        if let Some(pid) = pid {
            return pid;
        }
        assert!(
            Instant::now() < deadline,
            "backend {application_name} never waited on a lock"
        );
        sleep(Duration::from_millis(10)).await;
    }
}

/// Whether `pid` currently holds a granted lock on `relname`.
pub async fn pid_holds_relation_lock(pool: &PgPool, pid: i32, relname: &str) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM pg_locks l \
             JOIN pg_class c ON c.oid = l.relation \
             WHERE l.pid = $1 AND l.locktype = 'relation' AND l.granted AND c.relname = $2 \
         )",
    )
    .bind(pid)
    .bind(relname)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// SHA-256 of `bytes`.
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// An organization with a fresh id.
pub async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Hook Test Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// An invited user who is a member of `org`. Returns the user id.
pub async fn member(pool: &PgPool, org: Uuid) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, status) VALUES ($1, 'Hook Test Member', 'invited')",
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

/// A Workspace asset of `kind` owned by `owner`.
pub async fn asset(pool: &PgPool, org: Uuid, owner: Uuid, kind: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Hook test asset', $4)",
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

/// Marks `asset` trashed in place, as the trash operation does.
pub async fn trash_asset_sql(pool: &PgPool, org: Uuid, asset: Uuid) {
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(asset)
    .execute(pool)
    .await
    .unwrap();
}

/// A ready blob of `size` bytes.
pub async fn blob(pool: &PgPool, org: Uuid, size: i64) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, storage_key, \
         expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'ready', $5, \
         now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Whether the `blobs` row `blob_id` exists in `org`.
pub async fn blob_exists(pool: &PgPool, org: Uuid, blob_id: Uuid) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM blobs WHERE org_id = $1 AND id = $2)")
        .bind(org)
        .bind(blob_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Inserts a `workspace_blob_refs` row for `blob_id` with the given live/trashed counts.
pub async fn insert_blob_ref(
    pool: &PgPool,
    org: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    live_ref_count: i32,
    trashed_ref_count: i32,
) {
    sqlx::query(
        "INSERT INTO workspace_blob_refs \
         (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(org)
    .bind(blob_id)
    .bind(size_bytes)
    .bind(live_ref_count)
    .bind(trashed_ref_count)
    .execute(pool)
    .await
    .unwrap();
}

/// Inserts an open `workspace_upload_reservations` row for `blob_id`.
pub async fn insert_upload_reservation(pool: &PgPool, org: Uuid, blob_id: Uuid, size_bytes: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(blob_id)
    .bind(size_bytes)
    .execute(pool)
    .await
    .unwrap();
}

/// The object-store key format enforced by `ck_crdt_snapshots_storage_key`.
pub fn storage_key(org: Uuid, id: Uuid) -> String {
    format!("crdt-snapshots/{org}/{id}.zst")
}

/// A snapshot metadata row to insert with plain SQL.
#[derive(Clone, Debug)]
pub struct Snap<'a> {
    pub id: Uuid,
    pub org: Uuid,
    pub asset: Uuid,
    pub kind: &'a str,
    pub name: Option<&'a str>,
    pub generation: i64,
    pub compacted_seq: i64,
    pub size_bytes: i64,
    pub sha256: [u8; 32],
    pub backend: &'a str,
    pub key: Option<String>,
}

impl<'a> Snap<'a> {
    pub fn new(org: Uuid, asset: Uuid, kind: &'a str, size_bytes: i64) -> Self {
        Self {
            id: Uuid::now_v7(),
            org,
            asset,
            kind,
            name: None,
            generation: 1,
            compacted_seq: 0,
            size_bytes,
            sha256: [7; 32],
            backend: "pg",
            key: None,
        }
    }

    pub fn with_bytes(mut self, bytes: &[u8]) -> Self {
        self.size_bytes = i64::try_from(bytes.len()).unwrap();
        self.sha256 = sha256(bytes);
        self
    }

    pub fn with_generation(mut self, generation: i64, compacted_seq: i64) -> Self {
        self.generation = generation;
        self.compacted_seq = compacted_seq;
        self
    }

    pub fn in_s3(mut self) -> Self {
        self.backend = "s3";
        self.key = Some(storage_key(self.org, self.id));
        self
    }

    pub fn named(mut self, name: &'a str) -> Self {
        self.kind = "named";
        self.name = Some(name);
        self
    }
}

pub async fn insert_snapshot(pool: &PgPool, s: &Snap<'_>) -> Uuid {
    sqlx::query(
        "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, kind, name, \
         size_bytes, sha256, compression, storage_backend, storage_key) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'zstd', $10, $11)",
    )
    .bind(s.id)
    .bind(s.org)
    .bind(s.asset)
    .bind(s.generation)
    .bind(s.compacted_seq)
    .bind(s.kind)
    .bind(s.name)
    .bind(s.size_bytes)
    .bind(s.sha256.to_vec())
    .bind(s.backend)
    .bind(s.key.as_deref())
    .execute(pool)
    .await
    .unwrap();
    s.id
}

pub async fn insert_payload(pool: &PgPool, org: Uuid, asset: Uuid, snapshot: Uuid, bytes: &[u8]) {
    sqlx::query(
        "INSERT INTO crdt_snapshot_payloads (id, org_id, asset_id, snapshot_id, payload) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(snapshot)
    .bind(bytes)
    .execute(pool)
    .await
    .unwrap();
}

/// Inserts a `pg` snapshot with matching `size_bytes`, `sha256` and payload bytes.
pub async fn insert_pg_snapshot_with_body(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    kind: &str,
    bytes: &[u8],
) -> Uuid {
    let snap = Snap::new(org, asset, kind, 1).with_bytes(bytes);
    let id = insert_snapshot(pool, &snap).await;
    insert_payload(pool, org, asset, id, bytes).await;
    id
}

#[derive(Clone, Copy, Debug)]
pub struct HeadSeed {
    pub generation: i64,
    pub last_seq: i64,
    pub compacted_seq: i64,
    pub current: Option<Uuid>,
    pub pending_count: i32,
    pub pending_bytes: i64,
}

impl HeadSeed {
    pub fn empty() -> Self {
        Self {
            generation: 1,
            last_seq: 0,
            compacted_seq: 0,
            current: None,
            pending_count: 0,
            pending_bytes: 0,
        }
    }
}

pub async fn insert_head(pool: &PgPool, org: Uuid, asset: Uuid, h: HeadSeed) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
         current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \
         last_update_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, \
         CASE WHEN $5::bigint <> $6::bigint THEN now() END, \
         CASE WHEN $5::bigint <> $6::bigint THEN now() END, \
         CASE WHEN $5::bigint <> $6::bigint THEN now() END)",
    )
    .bind(id)
    .bind(org)
    .bind(asset)
    .bind(h.generation)
    .bind(h.last_seq)
    .bind(h.compacted_seq)
    .bind(h.current)
    .bind(h.pending_count)
    .bind(h.pending_bytes)
    .execute(pool)
    .await
    .unwrap();
    id
}

pub async fn insert_update(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    generation: i64,
    seq: i64,
    payload: &[u8],
) {
    sqlx::query(
        "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(asset)
    .bind(generation)
    .bind(seq)
    .bind(payload)
    .execute(pool)
    .await
    .unwrap();
}

pub async fn insert_pin(pool: &PgPool, org: Uuid, asset: Uuid, snapshot: Uuid, blob: Uuid) {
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

pub async fn rows(pool: &PgPool, table: &str, org: Uuid) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {table} WHERE org_id = $1"
    )))
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap()
}

pub async fn asset_rows(pool: &PgPool, table: &str, asset: Uuid) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {table} WHERE asset_id = $1"
    )))
    .bind(asset)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The `blob.reclaim` jobs of `org`, as the blob ids they name.
pub async fn reclaim_jobs(pool: &PgPool, org: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT payload->>'blobId' FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim'",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Runs all pending `blob.reclaim` jobs for `org`, advancing past the grace period.
pub async fn run_reclaim_jobs(pool: &PgPool, org: Uuid) -> RunReport {
    let registry = JobRegistry::new()
        .register(Arc::new(BlobReclaimHandler::new()))
        .unwrap();
    run_due_jobs_for_org(
        pool,
        &registry,
        org,
        Some(BLOB_RECLAIM_JOB),
        BLOB_RECLAIM_GRACE_SECS + 60,
        20,
    )
    .await
    .unwrap()
}

pub async fn orphan_keys_with(pool: &PgPool, storage_key: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crdt_snapshot_orphan_keys WHERE storage_key = $1")
        .bind(storage_key)
        .fetch_one(pool)
        .await
        .unwrap()
}
