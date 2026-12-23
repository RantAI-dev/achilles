//! The SQL steps of a compaction commit (plan items 20 to 24 and 25a). Each step runs on the caller's
//! transaction and never begins or commits one. W4-3b (naming, restore, thinning) reuses them, so
//! each is `pub(crate)`.
//!
//! Lock rule (plan decision 12). A commit locks the organization `FOR KEY SHARE` (see `lock_order`),
//! then the asset `FOR SHARE`, then the head `FOR UPDATE`, then the previous snapshot `FOR UPDATE`,
//! then the blobs `FOR KEY SHARE`, then inserts the pins and
//! the scheduled jobs and outbox rows. A `crdt_snapshots` row is locked or deleted only after its
//! asset's `crdt_heads` row is locked `FOR UPDATE` in the same transaction. Otherwise a delete of the
//! current snapshot would invert against compaction through the head pointer's foreign key. Every
//! writer that deletes or replaces a snapshot, or deletes the updates of an asset, locks the head
//! `FOR UPDATE`. The duplicate's `FOR KEY SHARE` on the head relies on it.

use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CrdtError;
use crate::lock_order::lock_organization;
use crate::snapshot::{SnapshotMeta, SnapshotStore};

const LOCK_ASSET_SQL: &str =
    "SELECT 1 FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR SHARE";

const LOCK_HEAD_SQL: &str = "SELECT generation, last_seq, compacted_seq, current_snapshot_id, \
     compaction_failures::bigint, pins_incomplete FROM crdt_heads WHERE org_id = $1 AND asset_id = $2 FOR UPDATE";

const LOCK_SNAPSHOT_SQL: &str =
    "SELECT kind FROM crdt_snapshots WHERE org_id = $1 AND id = $2 FOR UPDATE";

const INSERT_SNAPSHOT_SQL: &str = "INSERT INTO crdt_snapshots \
     (id, org_id, asset_id, generation, compacted_seq, kind, name, size_bytes, sha256, compression, \
      storage_backend, storage_key) \
     VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, 'zstd', 'pg', NULL)";

/// Moves the head past a merge. `CASE` keeps the invariant `(pending_since IS NULL) = (last_seq =
/// compacted_seq)`: an update newer than the merge keeps the timestamps set. A checkpoint also sets
/// `dirty_since` and `last_checkpoint_at`; a working merge leaves them alone (plan item 21).
const ADVANCE_HEAD_SQL: &str = "UPDATE crdt_heads SET current_snapshot_id = $3, \
     compacted_seq = $4::bigint, \
     pending_count = pending_count - $5::bigint, \
     pending_bytes = pending_bytes - $6::bigint, \
     pending_since = CASE WHEN last_seq > $4::bigint THEN now() END, \
     dirty_since = CASE WHEN NOT $7::boolean THEN dirty_since \
         WHEN last_seq > $4::bigint THEN now() END, \
     last_compacted_at = now(), \
     last_checkpoint_at = CASE WHEN $7::boolean THEN now() ELSE last_checkpoint_at END, \
     pins_incomplete = $8::boolean, compaction_failures = 0, next_compaction_at = NULL, \
     updated_at = now() \
     WHERE org_id = $1 AND asset_id = $2";

/// A re-pin that leaves the flag set counts as one more failure and waits `$5` seconds (plan item
/// 26). A re-pin that clears it resets both columns.
const SET_PINS_INCOMPLETE_SQL: &str = "UPDATE crdt_heads SET pins_incomplete = $3::boolean, \
     compaction_failures = $4::bigint, \
     next_compaction_at = CASE WHEN $3::boolean THEN now() + make_interval(secs => $5::float8) END, \
     updated_at = now() WHERE org_id = $1 AND asset_id = $2";

const PROMOTE_SQL: &str = "UPDATE crdt_snapshots SET kind = 'checkpoint', updated_at = now() \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3 AND kind = 'working'";

const STAMP_CHECKPOINT_SQL: &str = "UPDATE crdt_heads SET dirty_since = NULL, \
     last_checkpoint_at = now(), compaction_failures = 0, next_compaction_at = NULL, \
     updated_at = now() WHERE org_id = $1 AND asset_id = $2";

const CLEAR_DIRTY_SQL: &str = "UPDATE crdt_heads SET dirty_since = NULL, compaction_failures = 0, \
     next_compaction_at = NULL, updated_at = now() WHERE org_id = $1 AND asset_id = $2";

const DELETE_SNAPSHOT_SQL: &str =
    "DELETE FROM crdt_snapshots WHERE org_id = $1 AND asset_id = $2 AND id = $3";

const DELETE_UPDATES_SQL: &str = "DELETE FROM crdt_updates \
     WHERE org_id = $1 AND asset_id = $2 AND generation = $3 AND seq <= $4";

/// The head row as the commit locked it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HeadLock {
    pub(crate) generation: i64,
    pub(crate) last_seq: i64,
    pub(crate) compacted_seq: i64,
    pub(crate) current_snapshot_id: Option<Uuid>,
    /// `compaction_failures` as the lock read it. A re-pin that leaves blobs pending counts one more.
    pub(crate) compaction_failures: i64,
    pub(crate) pins_incomplete: bool,
}

impl HeadLock {
    /// Whether the locked head still reads what prepare read: the generation, the compacted seq and
    /// the current snapshot (plan item 20). Any other value means the merge is stale.
    pub(crate) fn reads(&self, generation: i64, compacted_seq: i64, current: Option<Uuid>) -> bool {
        self.generation == generation
            && self.compacted_seq == compacted_seq
            && self.current_snapshot_id == current
    }
}

/// Locks the organization `FOR KEY SHARE`, then the asset `FOR SHARE`. `false` when the organization
/// or the asset is gone, so the commit refuses as a missing asset.
pub(crate) async fn lock_asset(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<bool, CrdtError> {
    if !lock_organization(conn, org_id).await? {
        return Ok(false);
    }
    let row: Option<i32> = sqlx::query_scalar(LOCK_ASSET_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    Ok(row.is_some())
}

/// Locks the head `FOR UPDATE`. `None` when the asset has no head.
pub(crate) async fn lock_head(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Option<HeadLock>, CrdtError> {
    let row: Option<(i64, i64, i64, Option<Uuid>, i64, bool)> = sqlx::query_as(LOCK_HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(
        |(generation, last_seq, compacted_seq, current_snapshot_id, failures, pins_incomplete)| {
            HeadLock {
                generation,
                last_seq,
                compacted_seq,
                current_snapshot_id,
                compaction_failures: failures,
                pins_incomplete,
            }
        },
    ))
}

/// Locks the snapshot the head points at and returns its kind. Call it after [`lock_head`] in the
/// same transaction (see the lock rule above). `None` when the row is missing, which the foreign
/// key rules out.
pub(crate) async fn lock_snapshot_kind(
    conn: &mut PgConnection,
    org_id: Uuid,
    snapshot_id: Uuid,
) -> Result<Option<String>, CrdtError> {
    let kind: Option<String> = sqlx::query_scalar(LOCK_SNAPSHOT_SQL)
        .bind(org_id)
        .bind(snapshot_id)
        .fetch_optional(conn)
        .await?;
    Ok(kind)
}

/// Inserts the metadata row of a new `pg` snapshot, then its payload through `store`. The caller
/// has locked the asset `FOR SHARE`, and calls this before it locks the head, so the payload write
/// does not hold up appends (plan item 20).
pub(crate) async fn insert_snapshot(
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

/// The head's move past a merge: the new current snapshot, the merged counts and the pin status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HeadMove {
    pub(crate) snapshot_id: Uuid,
    /// `L`, the last seq the merge covers.
    pub(crate) compacted_seq: i64,
    pub(crate) merged_count: i64,
    pub(crate) merged_bytes: i64,
    /// Whether the merge is a checkpoint.
    pub(crate) checkpoint: bool,
    /// Whether a referenced blob is still pending (plan item 21).
    pub(crate) pins_incomplete: bool,
}

/// Moves the head to `snapshot_id` and resets its failure backoff. Call it under the head lock.
pub(crate) async fn move_head(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    head: &HeadMove,
) -> Result<(), CrdtError> {
    sqlx::query(ADVANCE_HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(head.snapshot_id)
        .bind(head.compacted_seq)
        .bind(head.merged_count)
        .bind(head.merged_bytes)
        .bind(head.checkpoint)
        .bind(head.pins_incomplete)
        .execute(conn)
        .await?;
    Ok(())
}

/// Sets `pins_incomplete` after a re-pin (plan items 25a and 26). `failures` is the count the head
/// keeps and `wait` the time before its next attempt. A cleared flag passes zero and `Duration::ZERO`.
pub(crate) async fn set_pins_incomplete(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    incomplete: bool,
    failures: i64,
    wait: Duration,
) -> Result<(), CrdtError> {
    sqlx::query(SET_PINS_INCOMPLETE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(incomplete)
        .bind(failures)
        .bind(wait.as_secs_f64())
        .execute(conn)
        .await?;
    Ok(())
}

/// Deletes one snapshot row. Its payload and its pins cascade, and the orphan-key trigger queues its
/// storage key if it has one. The head must already point elsewhere (the pointer's foreign key).
pub(crate) async fn delete_snapshot(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    snapshot_id: Uuid,
) -> Result<(), CrdtError> {
    sqlx::query(DELETE_SNAPSHOT_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(snapshot_id)
        .execute(conn)
        .await?;
    Ok(())
}

/// Deletes the updates of `generation` up to and including `last_seq`. Call it after the head moved.
pub(crate) async fn delete_updates_through(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    generation: i64,
    last_seq: i64,
) -> Result<(), CrdtError> {
    sqlx::query(DELETE_UPDATES_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(generation)
        .bind(last_seq)
        .execute(conn)
        .await?;
    Ok(())
}

/// Promotes the snapshot `snapshot_id` from `working` to `checkpoint` under the same id. `true`
/// when the row was `working` and is now promoted; `false` when another promoter got there first
/// (plan item 24).
pub(crate) async fn promote_working(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    snapshot_id: Uuid,
) -> Result<bool, CrdtError> {
    let done = sqlx::query(PROMOTE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(snapshot_id)
        .execute(conn)
        .await?;
    Ok(done.rows_affected() == 1)
}

/// Clears `dirty_since` after a promotion and stamps `last_checkpoint_at`, and resets the backoff.
pub(crate) async fn stamp_checkpoint(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<(), CrdtError> {
    sqlx::query(STAMP_CHECKPOINT_SQL)
        .bind(org_id)
        .bind(asset_id)
        .execute(conn)
        .await?;
    Ok(())
}

/// Clears `dirty_since` and resets the backoff, for a checkpoint that has nothing to merge or promote.
pub(crate) async fn clear_dirty(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<(), CrdtError> {
    sqlx::query(CLEAR_DIRTY_SQL)
        .bind(org_id)
        .bind(asset_id)
        .execute(conn)
        .await?;
    Ok(())
}

/// What the `asset.content_updated` row of a merge says (plan item 11). The text is not in it.
pub(crate) struct ContentUpdated {
    pub(crate) org_id: Uuid,
    pub(crate) asset_id: Uuid,
    pub(crate) asset_kind: AssetKind,
    pub(crate) generation: i64,
    pub(crate) snapshot_id: Uuid,
    pub(crate) compacted_seq: i64,
    /// Why the row is written: `"working"`, `"checkpoint"` or `"named"` for a merge, `"restore"` for a
    /// restored version, `"duplicate"` for the first snapshot of a duplicate's copy (see
    /// `duplicate.rs`), `"import"` for the first snapshot of an imported file (see `seed.rs`).
    pub(crate) reason: &'static str,
}

/// Writes the `asset.content_updated` row in the caller's transaction. Consumers only, so no handler
/// runs for it (plan item 11).
pub(crate) async fn insert_content_updated(
    conn: &mut PgConnection,
    event: &ContentUpdated,
) -> Result<(), CrdtError> {
    insert_content_updated_as(conn, Uuid::now_v7(), event).await
}

/// The same row under `id`, so its writer can later ask whether the row landed.
pub(crate) async fn insert_content_updated_as(
    conn: &mut PgConnection,
    id: Uuid,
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
            id,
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
