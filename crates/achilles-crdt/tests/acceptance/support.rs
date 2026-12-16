//! Fixtures for the acceptance modules. Plain SQL writes the rows a test starts from, and the
//! helpers build real Yjs v1 updates and check SQLSTATEs. Written by slice TA before the build; do
//! not edit to make a test pass.

use std::fmt::Debug;

use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;
use yrs::{Doc, Map, Transact};

pub use crate::pg::TestDb;

/// The Yjs map every acceptance update writes to.
const MAP: &str = "body";

/// An organization with a fresh id.
pub async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Acceptance Org')")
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
        "INSERT INTO users (id, display_name, status) VALUES ($1, 'Acceptance Member', 'invited')",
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

/// A Workspace asset of `kind` (`file`, `doc`, `sheet`, `slide`, `form` or `base`) owned by `owner`.
pub async fn asset(pool: &PgPool, org: Uuid, owner: Uuid, kind: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Acceptance asset', $4)",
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

/// Moves `asset` to the trash, as the trash action does.
pub async fn trash(pool: &PgPool, org: Uuid, asset: Uuid) {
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
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'ready', $5, now() + interval '1 hour', now())",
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

/// The object-store key a snapshot stores under: the format the table's CHECK enforces.
pub fn storage_key(org: Uuid, id: Uuid) -> String {
    format!("crdt-snapshots/{org}/{id}.zst")
}

/// A snapshot row to insert with plain SQL. The compression is always `zstd`.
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
    /// A snapshot of `kind` in PostgreSQL, generation 1, compacted seq 0.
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

    /// Moves the snapshot to S3 under its storage key.
    pub fn in_s3(mut self) -> Self {
        self.backend = "s3";
        self.key = Some(storage_key(self.org, self.id));
        self
    }

    /// Makes the snapshot named `name`.
    pub fn named(mut self, name: &'a str) -> Self {
        self.kind = "named";
        self.name = Some(name);
        self
    }
}

/// Inserts a snapshot row. The error is the database's, for tests that expect one.
pub async fn try_insert_snapshot(pool: &PgPool, s: &Snap<'_>) -> Result<Uuid, sqlx::Error> {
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
    .await?;
    Ok(s.id)
}

/// Inserts a snapshot row that must succeed.
pub async fn insert_snapshot(pool: &PgPool, s: &Snap<'_>) -> Uuid {
    try_insert_snapshot(pool, s).await.unwrap()
}

/// Stores `bytes` as the payload of `snapshot`.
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

/// The head row of an asset, as a test seeds it. `current` must be a snapshot of the same asset.
#[derive(Clone, Copy, Debug)]
pub struct HeadSeed {
    pub generation: i64,
    pub last_seq: i64,
    pub compacted_seq: i64,
    pub current: Option<Uuid>,
}

impl HeadSeed {
    /// A head at generation 1 with no update and no snapshot.
    pub fn empty() -> Self {
        Self {
            generation: 1,
            last_seq: 0,
            compacted_seq: 0,
            current: None,
        }
    }
}

/// Inserts a head row. The error is the database's, for tests that expect one.
pub async fn try_insert_head(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    h: HeadSeed,
) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, compacted_seq, \
         current_snapshot_id, pending_since) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $5::bigint <> $6::bigint THEN now() END)",
    )
    .bind(id)
    .bind(org)
    .bind(asset)
    .bind(h.generation)
    .bind(h.last_seq)
    .bind(h.compacted_seq)
    .bind(h.current)
    .execute(pool)
    .await?;
    Ok(id)
}

/// Inserts a head row that must succeed.
pub async fn insert_head(pool: &PgPool, org: Uuid, asset: Uuid, h: HeadSeed) -> Uuid {
    try_insert_head(pool, org, asset, h).await.unwrap()
}

/// Inserts one stored update row. The error is the database's.
pub async fn try_insert_update(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    generation: i64,
    seq: i64,
    payload: &[u8],
) -> Result<(), sqlx::Error> {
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
    .map(|_| ())
}

/// Pins `blob` to `snapshot`. The error is the database's.
pub async fn try_insert_pin(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
    snapshot: Uuid,
    blob: Uuid,
) -> Result<(), sqlx::Error> {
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
    .map(|_| ())
}

/// Inserts a pin that must succeed.
pub async fn insert_pin(pool: &PgPool, org: Uuid, asset: Uuid, snapshot: Uuid, blob: Uuid) {
    try_insert_pin(pool, org, asset, snapshot, blob)
        .await
        .unwrap();
}

/// The rows of `table` that belong to `org`. The table name is a constant of the caller.
pub async fn rows(pool: &PgPool, table: &str, org: Uuid) -> i64 {
    let n: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM {table} WHERE org_id = $1"
    )))
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    n
}

/// One Yjs v1 update that sets `key` to `value` in a fresh document. Each call is independent, so
/// a batch of them applies in any order.
pub fn key_update(key: &str, value: &str) -> Vec<u8> {
    let doc = Doc::new();
    let map = doc.get_or_insert_map(MAP);
    let mut txn = doc.transact_mut();
    map.insert(&mut txn, key, value);
    txn.encode_update_v1()
}

/// SHA-256 of `bytes`.
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// The SQLSTATE of a database error, or `None` for any other error.
pub fn sqlstate(err: &sqlx::Error) -> Option<String> {
    err.as_database_error()
        .and_then(|e| e.code())
        .map(|code| code.into_owned())
}

/// Panics unless `result` failed with the SQLSTATE `code`.
#[track_caller]
pub fn expect_sqlstate<T: Debug>(result: Result<T, sqlx::Error>, code: &str) {
    match result {
        Ok(value) => panic!("expected SQLSTATE {code}, got Ok({value:?})"),
        Err(err) => assert_eq!(
            sqlstate(&err).as_deref(),
            Some(code),
            "unexpected error: {err}"
        ),
    }
}
