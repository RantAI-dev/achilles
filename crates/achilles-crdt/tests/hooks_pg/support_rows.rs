//! Row readers and duplicate-transaction helpers shared by the `hooks_pg` modules.

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, HookActor, StorageHookError,
};
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

/// Opens a duplicate transaction as `WorkspaceService::duplicate_asset` does.
pub async fn open_duplicate(
    pool: &PgPool,
    org: Uuid,
    source: Uuid,
) -> (Transaction<'static, Postgres>, Uuid, AssetKind) {
    let mut tx = achilles_db::begin_request(pool).await.unwrap();
    sqlx::query("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
        .bind(org)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let (kind, owner): (String, Uuid) = sqlx::query_as(
        "SELECT kind, owner_id FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR SHARE",
    )
    .bind(org)
    .bind(source)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let kind = AssetKind::parse(&kind).unwrap();
    let copy = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, $3, 'Hook test copy', $4)",
    )
    .bind(copy)
    .bind(org)
    .bind(kind.as_str())
    .bind(owner)
    .execute(&mut *tx)
    .await
    .unwrap();
    (tx, copy, kind)
}

pub fn dup_of(org: Uuid, source: Uuid, copy: Uuid, kind: AssetKind) -> AssetDuplicate {
    AssetDuplicate {
        org_id: org,
        source_asset_id: source,
        new_asset_id: copy,
        kind,
        actor: HookActor::system(),
    }
}

pub async fn duplicate(
    pool: &PgPool,
    hook: &dyn AssetDuplicateHook<PgConnection>,
    org: Uuid,
    source: Uuid,
) -> Result<Uuid, StorageHookError> {
    let (mut tx, copy, kind) = open_duplicate(pool, org, source).await;
    match hook
        .duplicate(&mut *tx, &dup_of(org, source, copy, kind))
        .await
    {
        Ok(()) => {
            tx.commit().await.unwrap();
            Ok(copy)
        }
        Err(err) => {
            tx.rollback().await.unwrap();
            Err(err)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct HeadRow {
    pub generation: i64,
    pub last_seq: i64,
    pub compacted_seq: i64,
    pub current_snapshot_id: Option<Uuid>,
    pub pending_count: i32,
    pub pending_bytes: i64,
    pub pending_since: bool,
    pub dirty_since: bool,
    pub last_update_at: bool,
    pub last_compacted_at: bool,
    pub last_checkpoint_at: bool,
    pub compaction_failures: i32,
    pub next_compaction_at: bool,
    pub pins_incomplete: bool,
}

pub async fn head_row(pool: &PgPool, asset: Uuid) -> Option<HeadRow> {
    sqlx::query_as(
        "SELECT generation, last_seq, compacted_seq, current_snapshot_id, pending_count, \
         pending_bytes, pending_since IS NOT NULL AS pending_since, \
         dirty_since IS NOT NULL AS dirty_since, \
         last_update_at IS NOT NULL AS last_update_at, \
         last_compacted_at IS NOT NULL AS last_compacted_at, \
         last_checkpoint_at IS NOT NULL AS last_checkpoint_at, \
         compaction_failures, next_compaction_at IS NOT NULL AS next_compaction_at, \
         pins_incomplete \
         FROM crdt_heads WHERE asset_id = $1",
    )
    .bind(asset)
    .fetch_optional(pool)
    .await
    .unwrap()
}

#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct SnapshotRow {
    pub id: Uuid,
    pub kind: String,
    pub generation: i64,
    pub compacted_seq: i64,
    pub name: Option<String>,
    pub size_bytes: i64,
    pub sha256: Vec<u8>,
    pub storage_backend: String,
    pub storage_key: Option<String>,
}

pub async fn snapshot_rows(pool: &PgPool, asset: Uuid) -> Vec<SnapshotRow> {
    sqlx::query_as(
        "SELECT id, kind, generation, compacted_seq, name, size_bytes, sha256, storage_backend, \
         storage_key FROM crdt_snapshots WHERE asset_id = $1 ORDER BY id",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct UpdateRow {
    pub generation: i64,
    pub seq: i64,
    pub payload: Vec<u8>,
}

pub async fn update_rows(pool: &PgPool, asset: Uuid) -> Vec<UpdateRow> {
    sqlx::query_as(
        "SELECT generation, seq, payload FROM crdt_updates WHERE asset_id = $1 \
         ORDER BY generation, seq",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

pub async fn payload_of(pool: &PgPool, snapshot: Uuid) -> Option<Vec<u8>> {
    sqlx::query_scalar("SELECT payload FROM crdt_snapshot_payloads WHERE snapshot_id = $1")
        .bind(snapshot)
        .fetch_optional(pool)
        .await
        .unwrap()
}

pub async fn payloads_of(pool: &PgPool, asset: Uuid) -> Vec<(Uuid, Vec<u8>)> {
    sqlx::query_as(
        "SELECT snapshot_id, payload FROM crdt_snapshot_payloads WHERE asset_id = $1 \
         ORDER BY snapshot_id",
    )
    .bind(asset)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct OutboxRow {
    pub aggregate_type: String,
    pub aggregate_id: Uuid,
    pub event_type: String,
    pub delivery_mode: String,
    pub payload: Value,
}

pub async fn content_updated_rows(pool: &PgPool, org: Uuid) -> Vec<OutboxRow> {
    sqlx::query_as(
        "SELECT aggregate_type, aggregate_id, event_type, delivery_mode, payload \
         FROM outbox_events WHERE org_id = $1 AND event_type = 'asset.content_updated' \
         ORDER BY created_at, id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}
