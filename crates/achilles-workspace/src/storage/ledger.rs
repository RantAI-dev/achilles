//! The org row of `workspace_org_storage`, the used-bytes sum, and the per-blob reference ledger
//! `workspace_blob_refs`. The caller of every function that writes a counter holds the org row;
//! see the module doc for the lock order.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use achilles_blobs::schedule_blob_reclaims;
use achilles_core::workspace_hooks::{StorageHookError, StorageQuotaContributor};
use sqlx::PgConnection;
use uuid::Uuid;

use super::failure::{hook_failure, invariant};
use crate::error::WorkspaceError;
use crate::files::{storage_limit_reached, within_limit};

/// The three byte counters of one org's `workspace_org_storage` row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OrgStorage {
    pub active_blob_bytes: i64,
    pub trashed_blob_bytes: i64,
    pub reserved_bytes: i64,
}

impl OrgStorage {
    /// The counters of an org with no row: every counter is zero.
    const ZERO: Self = Self {
        active_blob_bytes: 0,
        trashed_blob_bytes: 0,
        reserved_bytes: 0,
    };
}

/// Locks the organization row `FOR KEY SHARE`, the same first lock `lock_row` takes; `false`
/// when the organization is already gone. A write that will lock asset rows or insert rows
/// under this organization takes it as its transaction's first statement: an organization
/// delete locks the organization row and then cascades to those rows, so locking an asset
/// first would wait on the delete while the delete waited on the asset (40P01).
pub(crate) async fn lock_organization_row(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let locked: Option<Uuid> =
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
            .bind(org_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(locked.is_some())
}

/// Creates the org's row when absent (`INSERT ... ON CONFLICT (org_id) DO NOTHING`), then locks it
/// `FOR UPDATE` and returns its counters. A database error is returned as it is, for the callers
/// that map it themselves.
pub(crate) async fn lock_row(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<OrgStorage, sqlx::Error> {
    // Lock the organization first, in the order an organization delete takes it, before the storage row.
    lock_organization_row(conn, org_id).await?;
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING",
    )
    .bind(org_id)
    .execute(&mut *conn)
    .await?;
    let (active_blob_bytes, trashed_blob_bytes, reserved_bytes): (i64, i64, i64) = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE",
    )
    .bind(org_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(OrgStorage {
        active_blob_bytes,
        trashed_blob_bytes,
        reserved_bytes,
    })
}

/// The counters without a lock: zeros when the org has no row yet. For a read that must not wait,
/// such as the upload guard's refusal check.
pub(crate) async fn read_row(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<OrgStorage, sqlx::Error> {
    let row: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        Some((active_blob_bytes, trashed_blob_bytes, reserved_bytes)) => OrgStorage {
            active_blob_bytes,
            trashed_blob_bytes,
            reserved_bytes,
        },
        None => OrgStorage::ZERO,
    })
}

/// Creates the org's row when absent, then locks it `FOR UPDATE` and returns its counters.
pub async fn lock_org_storage(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<OrgStorage, WorkspaceError> {
    Ok(lock_row(conn, org_id).await?)
}

/// `active + trashed + reserved` plus each contributor's bytes. Takes no row lock.
pub async fn used_bytes(
    conn: &mut PgConnection,
    org_id: Uuid,
    storage: &OrgStorage,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<u64, WorkspaceError> {
    Ok(used_total(conn, org_id, storage, contributors).await?)
}

/// [`used_bytes`] with the hook error type, for the guards that return one.
pub(crate) async fn used_total(
    conn: &mut PgConnection,
    org_id: Uuid,
    storage: &OrgStorage,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<u64, StorageHookError> {
    let mut used = ledger_bytes(storage)?;
    for contributor in contributors {
        let bytes = contributor.used_bytes(&mut *conn, org_id).await?;
        used = used
            .checked_add(bytes)
            .ok_or_else(|| invariant("the used bytes overflow"))?;
    }
    Ok(used)
}

/// The ledger's own share of the used bytes.
fn ledger_bytes(storage: &OrgStorage) -> Result<u64, StorageHookError> {
    [
        storage.active_blob_bytes,
        storage.trashed_blob_bytes,
        storage.reserved_bytes,
    ]
    .into_iter()
    .try_fold(0_u64, |total, bytes| {
        let bytes = u64::try_from(bytes).map_err(|_| invariant("a ledger counter is negative"))?;
        total
            .checked_add(bytes)
            .ok_or_else(|| invariant("the used bytes overflow"))
    })
}

/// The bytes a blob adds to `active_blob_bytes`: all of them when it has a live reference.
fn active_part(size: i64, live: i32) -> i64 {
    if live > 0 { size } else { 0 }
}

/// The bytes a blob adds to `trashed_blob_bytes`: all of them when it has no live reference but a
/// trashed one.
fn trashed_part(size: i64, live: i32, trashed: i32) -> i64 {
    if live == 0 && trashed > 0 { size } else { 0 }
}

/// One blob's change of references in a set-based ledger write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RefDelta {
    pub blob_id: Uuid,
    /// The size a new refs row gets; a row that exists keeps its own.
    pub size_bytes: i64,
    pub live: i32,
    pub trashed: i32,
}

struct SummedDelta {
    size_bytes: i64,
    live: i64,
    trashed: i64,
}

/// [`apply_ref_delta`] for many blobs in a fixed number of statements. The deltas of one blob are
/// summed first. The caller holds the org row `FOR UPDATE`.
pub async fn apply_ref_deltas(
    conn: &mut PgConnection,
    org_id: Uuid,
    deltas: &[RefDelta],
) -> Result<(), WorkspaceError> {
    apply_ref_deltas_inner(conn, org_id, deltas).await?;
    Ok(())
}

/// Moves one blob's references by `live_delta` and `trashed_delta` and keeps the partition: a blob
/// with live references counts in `active_blob_bytes`; a blob with only trashed references counts in
/// `trashed_blob_bytes`; a blob with none is deleted from the ledger and gets `blob.reclaim`. The
/// caller holds the org row `FOR UPDATE`. Returns the bytes newly added to `active_blob_bytes`.
pub async fn apply_ref_delta(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    live_delta: i32,
    trashed_delta: i32,
) -> Result<i64, WorkspaceError> {
    apply_ref_deltas_inner(
        conn,
        org_id,
        &[RefDelta {
            blob_id,
            size_bytes,
            live: live_delta,
            trashed: trashed_delta,
        }],
    )
    .await
}

async fn apply_ref_deltas_inner(
    conn: &mut PgConnection,
    org_id: Uuid,
    deltas: &[RefDelta],
) -> Result<i64, WorkspaceError> {
    let mut sums: BTreeMap<Uuid, SummedDelta> = BTreeMap::new();
    for delta in deltas {
        let entry = sums.entry(delta.blob_id).or_insert(SummedDelta {
            size_bytes: delta.size_bytes,
            live: 0,
            trashed: 0,
        });
        entry.live = entry
            .live
            .checked_add(i64::from(delta.live))
            .ok_or_else(|| WorkspaceError::Hook(invariant("a reference count overflows")))?;
        entry.trashed = entry
            .trashed
            .checked_add(i64::from(delta.trashed))
            .ok_or_else(|| WorkspaceError::Hook(invariant("a reference count overflows")))?;
    }
    sums.retain(|_, sum| sum.live != 0 || sum.trashed != 0);
    if sums.is_empty() {
        return Ok(0);
    }

    let blob_ids: Vec<Uuid> = sums.keys().copied().collect();
    // Lock existing rows in ascending blob id order to stay in the canonical lock order.
    let rows: Vec<(Uuid, i64, i32, i32)> = sqlx::query_as(
        "SELECT blob_id, size_bytes, live_ref_count, trashed_ref_count \
         FROM workspace_blob_refs \
         WHERE org_id = $1 AND blob_id = ANY($2) \
         ORDER BY blob_id \
         FOR UPDATE",
    )
    .bind(org_id)
    .bind(&blob_ids)
    .fetch_all(&mut *conn)
    .await?;
    let existing: HashMap<Uuid, (i64, i32, i32)> = rows
        .into_iter()
        .map(|(id, size, live, trashed)| (id, (size, live, trashed)))
        .collect();

    // Check every blob before any write so a bad entry leaves the ledger and jobs untouched.
    let mut to_delete: Vec<Uuid> = Vec::new();
    let mut upsert_ids: Vec<Uuid> = Vec::new();
    let mut upsert_sizes: Vec<i64> = Vec::new();
    let mut upsert_live: Vec<i32> = Vec::new();
    let mut upsert_trashed: Vec<i32> = Vec::new();
    let mut active_delta: i64 = 0;
    let mut trashed_delta: i64 = 0;
    let mut added_active: i64 = 0;

    for (blob_id, sum) in sums {
        let current = existing.get(&blob_id).copied();
        let (size, old_live, old_trashed) = current.unwrap_or((sum.size_bytes, 0, 0));
        let new_live = i64::from(old_live)
            .checked_add(sum.live)
            .ok_or_else(|| WorkspaceError::Hook(invariant("a reference count overflows")))?;
        let new_trashed = i64::from(old_trashed)
            .checked_add(sum.trashed)
            .ok_or_else(|| WorkspaceError::Hook(invariant("a reference count overflows")))?;
        if new_live < 0 || new_trashed < 0 {
            return Err(WorkspaceError::Hook(invariant(
                "a reference count would go below zero",
            )));
        }
        let new_live = i32::try_from(new_live)
            .map_err(|_| WorkspaceError::Hook(invariant("a reference count overflows")))?;
        let new_trashed = i32::try_from(new_trashed)
            .map_err(|_| WorkspaceError::Hook(invariant("a reference count overflows")))?;

        let old_active = active_part(size, old_live);
        let old_trashed_bytes = trashed_part(size, old_live, old_trashed);
        let new_active = active_part(size, new_live);
        let new_trashed_bytes = trashed_part(size, new_live, new_trashed);
        let blob_active_delta = new_active
            .checked_sub(old_active)
            .ok_or_else(|| WorkspaceError::Hook(invariant("a ledger counter overflows")))?;
        let blob_trashed_delta = new_trashed_bytes
            .checked_sub(old_trashed_bytes)
            .ok_or_else(|| WorkspaceError::Hook(invariant("a ledger counter overflows")))?;
        active_delta = active_delta
            .checked_add(blob_active_delta)
            .ok_or_else(|| WorkspaceError::Hook(invariant("a ledger counter overflows")))?;
        trashed_delta = trashed_delta
            .checked_add(blob_trashed_delta)
            .ok_or_else(|| WorkspaceError::Hook(invariant("a ledger counter overflows")))?;
        added_active = added_active
            .checked_add(blob_active_delta.max(0))
            .ok_or_else(|| WorkspaceError::Hook(invariant("a ledger counter overflows")))?;

        if new_live == 0 && new_trashed == 0 {
            if current.is_some() {
                to_delete.push(blob_id);
            }
        } else {
            upsert_ids.push(blob_id);
            upsert_sizes.push(size);
            upsert_live.push(new_live);
            upsert_trashed.push(new_trashed);
        }
    }

    if !to_delete.is_empty() {
        sqlx::query("DELETE FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = ANY($2)")
            .bind(org_id)
            .bind(&to_delete)
            .execute(&mut *conn)
            .await?;
    }
    if !upsert_ids.is_empty() {
        // Stored size_bytes wins on conflict; only the counts and updated_at change.
        sqlx::query(
            "INSERT INTO workspace_blob_refs \
             (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
             SELECT $1, id, size_bytes, live_ref_count, trashed_ref_count \
             FROM unnest($2::uuid[], $3::bigint[], $4::int[], $5::int[]) \
                 AS t (id, size_bytes, live_ref_count, trashed_ref_count) \
             ORDER BY id \
             ON CONFLICT (org_id, blob_id) DO UPDATE \
             SET live_ref_count = EXCLUDED.live_ref_count, \
                 trashed_ref_count = EXCLUDED.trashed_ref_count, \
                 updated_at = now()",
        )
        .bind(org_id)
        .bind(&upsert_ids)
        .bind(&upsert_sizes)
        .bind(&upsert_live)
        .bind(&upsert_trashed)
        .execute(&mut *conn)
        .await?;
    }
    adjust_ledger(conn, org_id, active_delta, trashed_delta).await?;
    if !to_delete.is_empty() {
        schedule_blob_reclaims(conn, org_id, &to_delete).await?;
    }
    Ok(added_active)
}

/// Moves `count` references of one blob from live to trashed: the Trash half of the strict
/// live-wins partition, so the blob's bytes leave `active_blob_bytes` only when its last live
/// reference moves. The caller holds the org row `FOR UPDATE`.
pub async fn shift_blob_to_trashed(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    count: i32,
) -> Result<(), WorkspaceError> {
    apply_ref_delta(conn, org_id, blob_id, size_bytes, -count, count).await?;
    Ok(())
}

/// Moves `count` references of one blob from trashed back to live: the Restore half of the
/// strict live-wins partition, so the blob's bytes return to `active_blob_bytes` when its
/// first live reference returns. The caller holds the org row `FOR UPDATE`.
pub async fn shift_blob_to_live(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    count: i32,
) -> Result<(), WorkspaceError> {
    apply_ref_delta(conn, org_id, blob_id, size_bytes, count, -count).await?;
    Ok(())
}

/// Adds the given deltas to the org's byte counters. The caller holds the row, so it exists.
async fn adjust_ledger(
    conn: &mut PgConnection,
    org_id: Uuid,
    active_delta: i64,
    trashed_delta: i64,
) -> Result<(), WorkspaceError> {
    if active_delta == 0 && trashed_delta == 0 {
        return Ok(());
    }
    let result = sqlx::query(
        "UPDATE workspace_org_storage \
         SET active_blob_bytes = active_blob_bytes + $2, \
             trashed_blob_bytes = trashed_blob_bytes + $3, \
             updated_at = now() \
         WHERE org_id = $1",
    )
    .bind(org_id)
    .bind(active_delta)
    .bind(trashed_delta)
    .execute(&mut *conn)
    .await?;
    if result.rows_affected() != 1 {
        return Err(WorkspaceError::Hook(invariant(
            "the org storage row is missing under the ledger lock",
        )));
    }
    Ok(())
}

/// Writes one reservation and adds its size to `reserved_bytes`. The caller holds the org row
/// `FOR UPDATE` and has judged the quota. The reservation's key to `blobs` raises 23503 for a
/// blob that is gone.
pub(super) async fn insert_reservation(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
    size_bytes: i64,
    ttl_secs: f64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + $4 * interval '1 second')",
    )
    .bind(org_id)
    .bind(blob_id)
    .bind(size_bytes)
    .bind(ttl_secs)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE workspace_org_storage \
         SET reserved_bytes = reserved_bytes + $2, updated_at = now() \
         WHERE org_id = $1",
    )
    .bind(org_id)
    .bind(size_bytes)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Gives the blob's reservation at least one more hour; `false` when it has none.
pub(super) async fn extend_reservation(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE workspace_upload_reservations \
         SET expires_at = GREATEST(expires_at, now() + interval '1 hour'), updated_at = now() \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Counts a ready blob that may be counted by nothing yet, as a document image registered from
/// a plain upload is. A blob with a reservation keeps it for at least another hour; one with a
/// Drive reference or a pin is counted already; any other gets a one hour reservation if it fits
/// `limit`. The caller holds the org row `FOR UPDATE` with the counters in `storage`. A blob that
/// `blob.reclaim` has just deleted is `NotFound`.
pub(crate) async fn reserve_uncounted(
    conn: &mut PgConnection,
    org_id: Uuid,
    storage: &OrgStorage,
    blob_id: Uuid,
    size_bytes: i64,
    limit: u64,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<(), WorkspaceError> {
    if extend_reservation(conn, org_id, blob_id).await? {
        return Ok(());
    }
    let referenced: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_blob_refs WHERE org_id = $1 AND blob_id = $2)",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(&mut *conn)
    .await?;
    if referenced || is_pinned(conn, org_id, blob_id).await? {
        return Ok(());
    }
    let used = used_bytes(conn, org_id, storage, contributors).await?;
    // A compaction takes no org lock, so it may have pinned the blob since the first look. Then
    // `used` can already hold these bytes, and judging them again would refuse an image that fits.
    if is_pinned(conn, org_id, blob_id).await? {
        return Ok(());
    }
    if !within_limit(used, size_bytes, limit) {
        return Err(storage_limit_reached());
    }
    insert_reservation(conn, org_id, blob_id, size_bytes, 3600.0)
        .await
        .map_err(|err| match err.as_database_error() {
            Some(db) if db.is_foreign_key_violation() => WorkspaceError::NotFound,
            _ => WorkspaceError::Database(err),
        })
}

async fn is_pinned(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND blob_id = $2)",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(&mut *conn)
    .await
}

/// Consumes one blob's upload reservation: deletes its row and lowers `reserved_bytes` by its
/// size, returning that size, or `None` when the blob had no reservation. The caller holds the
/// org row `FOR UPDATE`, so the delete and the subtraction are one ledger move (attach and the
/// thumbnail commit; reserved plus active is unchanged by consuming).
pub async fn take_reservation(
    conn: &mut PgConnection,
    org_id: Uuid,
    blob_id: Uuid,
) -> Result<Option<i64>, WorkspaceError> {
    let size: Option<i64> = sqlx::query_scalar(
        "DELETE FROM workspace_upload_reservations \
         WHERE org_id = $1 AND blob_id = $2 RETURNING size_bytes",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_optional(&mut *conn)
    .await?;
    if let Some(size) = size {
        subtract_reserved(conn, org_id, size).await?;
    }
    Ok(size)
}

/// Lowers `reserved_bytes` by `size`, never below zero. The caller holds the org row, so the row
/// exists. A drifted counter that cannot cover `size` would trip the `reserved_bytes >= 0` check
/// and could never be repaired by removing its reservations, so the subtraction clamps at zero
/// and the drift is logged for the reconciliation to report.
pub(super) async fn subtract_reserved(
    conn: &mut PgConnection,
    org_id: Uuid,
    size: i64,
) -> Result<(), StorageHookError> {
    let before: Option<i64> = sqlx::query_scalar(
        "UPDATE workspace_org_storage s \
         SET reserved_bytes = GREATEST(prior.before - $2, 0), updated_at = now() \
         FROM (SELECT org_id, reserved_bytes AS before FROM workspace_org_storage \
               WHERE org_id = $1) prior \
         WHERE s.org_id = prior.org_id \
         RETURNING prior.before",
    )
    .bind(org_id)
    .bind(size)
    .fetch_optional(&mut *conn)
    .await
    .map_err(hook_failure)?;
    let Some(before) = before else {
        return Err(invariant(
            "the org storage row is missing under the ledger lock",
        ));
    };
    if before < size {
        tracing::warn!(
            %org_id,
            reserved_before = before,
            size_bytes = size,
            "reserved_bytes is below the released reservations; clamped to zero"
        );
    }
    Ok(())
}
