//! The duplicate hook of CRDT assets: copies a Doc, Sheet or Slide's latest snapshot and pending
//! updates into the new asset. Pins are not copied.
//!
//! The caller holds the organization `FOR KEY SHARE` and the source row `FOR SHARE` (see
//! `lock_order`). The source head is read `FOR KEY SHARE`: a compaction or purge of the source waits
//! for the copy to commit, and an append does not, because its head update is `NO KEY UPDATE`. The
//! copy's rows follow the foreign keys: its snapshot and payload, then its head, its updates and the
//! outbox row.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicate, AssetDuplicateHook, BoxFuture, StorageHookError,
};
use sqlx::PgConnection;
use uuid::Uuid;

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::json;

use crate::error::CrdtError;
use crate::hooks::hook_error;
use crate::lock_order::lock_organization;
use crate::snapshot::{
    PgSnapshotStore, SnapshotMeta, SnapshotStore, StorageBackend, snapshot_meta,
};

/// The source head under `FOR KEY SHARE`: `generation` (G), `last_seq` (L), `compacted_seq` (C) and
/// the current snapshot (S).
const READ_HEAD_SQL: &str = "SELECT generation, last_seq, compacted_seq, current_snapshot_id \
     FROM crdt_heads WHERE org_id = $1 AND asset_id = $2 FOR KEY SHARE";

/// The rows B7 copies, as a count and a byte sum. `$3` is G, `$4` is C and `$5` is L.
const COUNT_PENDING_SQL: &str = "SELECT COUNT(*)::bigint, COALESCE(SUM(octet_length(payload)), 0)::bigint \
     FROM crdt_updates WHERE org_id = $1 AND asset_id = $2 AND generation = $3 \
     AND seq > $4 AND seq <= $5";

/// Copies the same rows into the copy as generation `$4`, with seq `seq - $5`. `$3` is the copy,
/// `$6` is G and `$7` is L.
const COPY_PENDING_SQL: &str = "INSERT INTO crdt_updates (id, org_id, asset_id, generation, seq, payload) \
     SELECT gen_random_uuid(), org_id, $3, $4, seq - $5, payload FROM crdt_updates \
     WHERE org_id = $1 AND asset_id = $2 AND generation = $6 AND seq > $5 AND seq <= $7";

/// The head of a new asset (B6). `$5` is its last seq, `$6` its snapshot and `$7` and `$8` the
/// pending count and bytes. The pending timestamps are set exactly when the copy has pending
/// updates; `last_checkpoint_at` stays NULL, because the copied snapshot is working, not a checkpoint.
const INSERT_HEAD_SQL: &str = "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, \
     compacted_seq, current_snapshot_id, pending_count, pending_bytes, pending_since, dirty_since, \
     last_update_at, last_checkpoint_at, pins_incomplete, compaction_failures, next_compaction_at, \
     last_compacted_at) \
     VALUES ($1, $2, $3, $4, $5, 0, $6, $7::integer, $8, \
     CASE WHEN $5 > 0 THEN now() END, CASE WHEN $5 > 0 THEN now() END, \
     CASE WHEN $5 > 0 THEN now() END, NULL, \
     $6 IS NOT NULL, 0, NULL, NULL)";

/// Copies a CRDT asset's content on duplicate. Registered once for Doc, Sheet and Slide.
#[derive(Clone)]
pub struct CrdtDuplicateHook {
    snapshots: Arc<dyn SnapshotStore>,
}

impl CrdtDuplicateHook {
    /// A hook that reads and writes snapshot bytes through `snapshots`.
    pub fn new(snapshots: Arc<dyn SnapshotStore>) -> Self {
        Self { snapshots }
    }
}

impl Default for CrdtDuplicateHook {
    fn default() -> Self {
        Self::new(Arc::new(PgSnapshotStore))
    }
}

impl AssetDuplicateHook<PgConnection> for CrdtDuplicateHook {
    fn name(&self) -> &'static str {
        "crdt"
    }

    fn handles(&self, kind: AssetKind) -> bool {
        matches!(kind, AssetKind::Doc | AssetKind::Sheet | AssetKind::Slide)
    }

    fn duplicate<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            copy_asset(conn, self.snapshots.as_ref(), dup)
                .await
                .map_err(hook_error)
        })
    }
}

/// Copies the source into the new asset, in the order the lock rule and the foreign keys require.
/// A source without a head writes nothing.
async fn copy_asset(
    conn: &mut PgConnection,
    snapshots: &dyn SnapshotStore,
    dup: &AssetDuplicate,
) -> Result<(), CrdtError> {
    if !lock_organization(&mut *conn, dup.org_id).await? {
        return Err(CrdtError::AssetNotFound);
    }
    let Some(source) = read_source_head(&mut *conn, dup).await? else {
        return Ok(());
    };
    // Read before anything is written, so a snapshot the store refuses leaves no row behind.
    let snapshot = match source.current_snapshot_id {
        Some(current) => Some(copy_snapshot(&mut *conn, snapshots, dup, current).await?),
        None => None,
    };
    let (count, bytes) = count_pending(&mut *conn, dup, &source).await?;
    let last_seq = source.last_seq - source.compacted_seq;
    insert_head(
        &mut *conn,
        dup.org_id,
        dup.new_asset_id,
        last_seq,
        (count, bytes),
        snapshot,
    )
    .await?;
    copy_pending(&mut *conn, dup, &source).await?;
    if let Some(snapshot_id) = snapshot {
        insert_content_updated(
            &mut *conn,
            &ContentUpdated {
                org_id: dup.org_id,
                asset_id: dup.new_asset_id,
                asset_kind: dup.kind,
                generation: INITIAL_GENERATION,
                snapshot_id,
                compacted_seq: 0,
                reason: "duplicate",
            },
        )
        .await?;
    }
    Ok(())
}

/// The source head, locked `FOR KEY SHARE`. `None` when the source has no head.
#[derive(Debug, Clone, Copy)]
struct SourceHead {
    generation: i64,
    last_seq: i64,
    compacted_seq: i64,
    current_snapshot_id: Option<Uuid>,
}

async fn read_source_head(
    conn: &mut PgConnection,
    dup: &AssetDuplicate,
) -> Result<Option<SourceHead>, CrdtError> {
    let row: Option<(i64, i64, i64, Option<Uuid>)> = sqlx::query_as(READ_HEAD_SQL)
        .bind(dup.org_id)
        .bind(dup.source_asset_id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(
        |(generation, last_seq, compacted_seq, current_snapshot_id)| SourceHead {
            generation,
            last_seq,
            compacted_seq,
            current_snapshot_id,
        },
    ))
}

/// Copies the stored bytes of the source snapshot into a new `pg` working snapshot of the copy
/// (B5), so the copy's first merge replaces it instead of leaving it unpinned beside the new one.
/// Returns its id. A store that cannot read the source fails here, before the copy writes a row.
async fn copy_snapshot(
    conn: &mut PgConnection,
    snapshots: &dyn SnapshotStore,
    dup: &AssetDuplicate,
    source_snapshot: Uuid,
) -> Result<Uuid, CrdtError> {
    let source = snapshot_meta(&mut *conn, dup.org_id, source_snapshot).await?;
    let stored = snapshots.get(&mut *conn, &source).await?;
    let copy = SnapshotMeta {
        id: Uuid::now_v7(),
        org_id: dup.org_id,
        asset_id: dup.new_asset_id,
        size_bytes: source.size_bytes,
        sha256: source.sha256,
        storage_backend: StorageBackend::Pg,
        storage_key: None,
    };
    insert_snapshot(
        conn,
        snapshots,
        &copy,
        "working",
        INITIAL_GENERATION,
        0,
        &stored,
    )
    .await?;
    Ok(copy.id)
}

/// The number and the byte total of the pending rows B7 copies.
async fn count_pending(
    conn: &mut PgConnection,
    dup: &AssetDuplicate,
    source: &SourceHead,
) -> Result<(i64, i64), CrdtError> {
    let counted: (i64, i64) = sqlx::query_as(COUNT_PENDING_SQL)
        .bind(dup.org_id)
        .bind(dup.source_asset_id)
        .bind(source.generation)
        .bind(source.compacted_seq)
        .bind(source.last_seq)
        .fetch_one(conn)
        .await?;
    Ok(counted)
}

/// Inserts the head of a new asset (B6): the copy of a duplicate, or one that starts from a seed.
/// It must exist before its updates, which reference it.
pub(crate) async fn insert_head(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    last_seq: i64,
    (count, bytes): (i64, i64),
    snapshot: Option<Uuid>,
) -> Result<(), CrdtError> {
    sqlx::query(INSERT_HEAD_SQL)
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(asset_id)
        .bind(INITIAL_GENERATION)
        .bind(last_seq)
        .bind(snapshot)
        .bind(count)
        .bind(bytes)
        .execute(conn)
        .await?;
    Ok(())
}

/// Copies the pending rows into the copy as generation 1, with seqs renumbered from one (B7).
async fn copy_pending(
    conn: &mut PgConnection,
    dup: &AssetDuplicate,
    source: &SourceHead,
) -> Result<(), CrdtError> {
    sqlx::query(COPY_PENDING_SQL)
        .bind(dup.org_id)
        .bind(dup.source_asset_id)
        .bind(dup.new_asset_id)
        .bind(INITIAL_GENERATION)
        .bind(source.compacted_seq)
        .bind(source.generation)
        .bind(source.last_seq)
        .execute(conn)
        .await?;
    Ok(())
}

/// The generation of a new head.
const INITIAL_GENERATION: i64 = 1;

const INSERT_SNAPSHOT_SQL: &str = "INSERT INTO crdt_snapshots \
     (id, org_id, asset_id, generation, compacted_seq, kind, name, size_bytes, sha256, compression, \
      storage_backend, storage_key) \
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, 'zstd', 'pg', NULL)";

/// Inserts the metadata row of a new `pg` snapshot, then its payload through `store`.
async fn insert_snapshot(
    conn: &mut PgConnection,
    store: &dyn SnapshotStore,
    meta: &SnapshotMeta,
    kind: &str,
    generation: i64,
    compacted_seq: i64,
    stored: &[u8],
) -> Result<(), CrdtError> {
    sqlx::query(INSERT_SNAPSHOT_SQL)
        .bind(meta.id)
        .bind(meta.org_id)
        .bind(meta.asset_id)
        .bind(generation)
        .bind(compacted_seq)
        .bind(kind)
        .bind(meta.size_bytes)
        .bind(meta.sha256.as_slice())
        .execute(&mut *conn)
        .await?;
    store.put(&mut *conn, meta, stored).await
}

/// The `asset.content_updated` row of a copy: its ids and why it was written.
struct ContentUpdated {
    org_id: Uuid,
    asset_id: Uuid,
    asset_kind: AssetKind,
    generation: i64,
    snapshot_id: Uuid,
    compacted_seq: i64,
    reason: &'static str,
}

/// Writes the `asset.content_updated` row in the caller's transaction. Consumers only, so no
/// handler runs for it.
async fn insert_content_updated(
    conn: &mut PgConnection,
    event: &ContentUpdated,
) -> Result<(), CrdtError> {
    let payload = json!({
        "assetId": event.asset_id.to_string(),
        "assetKind": event.asset_kind.as_str(),
        "generation": event.generation,
        "snapshotId": event.snapshot_id.to_string(),
        "compactedSeq": event.compacted_seq,
        "reason": event.reason,
    });
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(event.org_id),
            event_type: "asset.content_updated".to_owned(),
            aggregate_type: "asset".to_owned(),
            aggregate_id: event.asset_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: None,
            payload,
        },
    )
    .await
    .map_err(outbox_failure)
}

/// Maps an outbox error to the crate's error. A consumer-only row can fail only in the database.
fn outbox_failure(err: OutboxError) -> CrdtError {
    match err {
        OutboxError::Db(err) => CrdtError::Db(err),
        other => CrdtError::Db(sqlx::Error::Protocol(other.to_string())),
    }
}
