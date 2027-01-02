//! The two hooks other crates call: the storage quota contributor and the asset purge hook. Both
//! run on the caller's connection, inside the caller's transaction, and neither begins or commits.

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_core::meetings::BoxFuture;
use achilles_core::workspace_hooks::{AssetPurgeHook, StorageHookError, StorageQuotaContributor};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::CrdtError;
use crate::lock_order::lock_organization;

const HOOK: &str = "crdt";

/// Snapshot bytes of the org (every kind and backend) plus each distinct pinned blob once. A blob
/// that also has a `workspace_blob_refs` row or an upload reservation is left out: the ledger
/// counts it there (W4-2c Decision 14; a compaction that pins takes no org lock, so it can run
/// beside a request that reserves), so it counts once. The reads take no row lock, so a caller may
/// run this while it holds the org's head rows.
const USED_BYTES_SQL: &str = "SELECT \
     (SELECT COALESCE(SUM(s.size_bytes), 0) FROM crdt_snapshots s WHERE s.org_id = $1)::bigint \
     + (SELECT COALESCE(SUM(b.size), 0) FROM blobs b WHERE b.org_id = $1 AND EXISTS \
         (SELECT 1 FROM crdt_snapshot_blob_pins p WHERE p.org_id = b.org_id AND p.blob_id = b.id) \
         AND NOT EXISTS \
         (SELECT 1 FROM workspace_blob_refs r WHERE r.org_id = b.org_id AND r.blob_id = b.id) \
         AND NOT EXISTS \
         (SELECT 1 FROM workspace_upload_reservations v \
          WHERE v.org_id = b.org_id AND v.blob_id = b.id))::bigint";

const DELETE_HEAD_SQL: &str = "DELETE FROM crdt_heads WHERE org_id = $1 AND asset_id = $2";

/// The blobs the asset pins, locked in id order. A `blob.reclaim` of one of them ends first, and
/// none can hold one while the pins go.
const LOCK_PINNED_BLOBS_SQL: &str = "SELECT id FROM blobs WHERE org_id = $1 AND id IN \
     (SELECT blob_id FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND asset_id = $2) \
     ORDER BY id FOR KEY SHARE";

const DELETE_PINS_SQL: &str = "DELETE FROM crdt_snapshot_blob_pins \
     WHERE org_id = $1 AND asset_id = $2 RETURNING blob_id";

const DELETE_SNAPSHOTS_SQL: &str = "DELETE FROM crdt_snapshots WHERE org_id = $1 AND asset_id = $2";

/// The CRDT share of the org storage quota: snapshot bytes plus the distinct pinned blob bytes.
#[derive(Debug, Clone, Copy, Default)]
pub struct CrdtQuotaContributor;

impl StorageQuotaContributor<PgConnection> for CrdtQuotaContributor {
    fn name(&self) -> &'static str {
        HOOK
    }

    fn used_bytes<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async move {
            let used: i64 = sqlx::query_scalar(USED_BYTES_SQL)
                .bind(org_id)
                .fetch_one(conn)
                .await
                .map_err(hook_failure)?;
            u64::try_from(used).map_err(|_| StorageHookError {
                hook: HOOK,
                message: "negative byte total".to_owned(),
                is_retryable: false,
            })
        })
    }
}

/// Removes an asset's CRDT rows when the asset is purged, and schedules `blob.reclaim` for the
/// blobs only that asset pinned.
#[derive(Debug, Clone, Copy, Default)]
pub struct CrdtPurgeHook;

impl AssetPurgeHook<PgConnection> for CrdtPurgeHook {
    fn name(&self) -> &'static str {
        HOOK
    }

    fn lock_before_storage<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move { lock(conn, org_id, asset_id).await.map_err(hook_error) })
    }

    fn purge_asset<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        // Every kind has CRDT rows when it is a CRDT asset, so the purge runs for all of them.
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move { purge(conn, org_id, asset_id).await.map_err(hook_failure) })
    }
}

const LOCK_HEAD_SQL: &str = "SELECT generation, last_seq, compacted_seq, current_snapshot_id, \
     compaction_failures::bigint, pins_incomplete FROM crdt_heads WHERE org_id = $1 AND asset_id = $2 FOR UPDATE";

/// Locks the head `FOR UPDATE`. `None` when the asset has no head.
async fn lock_head(conn: &mut PgConnection, org_id: Uuid, asset_id: Uuid) -> Result<(), CrdtError> {
    sqlx::query(LOCK_HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    Ok(())
}

/// The organization, then the head `FOR UPDATE`: the canonical order puts both before the org
/// storage row.
async fn lock(conn: &mut PgConnection, org_id: Uuid, asset_id: Uuid) -> Result<(), CrdtError> {
    if lock_organization(conn, org_id).await? {
        lock_head(conn, org_id, asset_id).await?;
    }
    Ok(())
}

/// The order matters. The organization goes first, as in every write that locks an asset (see
/// `lock_order`). The head goes next, so its updates cascade and the snapshot pointer no longer
/// blocks the snapshot delete. The pinned blobs are locked before the pins go, so no reclaim that
/// holds one of them waits for this transaction (the lock rule of
/// `achilles_core::workspace_hooks`). The pins go before the snapshots, so their blob ids come back
/// for `blob.reclaim`. An organization that is already gone has no CRDT rows, so the purge writes
/// nothing.
async fn purge(conn: &mut PgConnection, org_id: Uuid, asset_id: Uuid) -> Result<(), sqlx::Error> {
    if !lock_organization(conn, org_id).await? {
        return Ok(());
    }
    sqlx::query(DELETE_HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query(LOCK_PINNED_BLOBS_SQL)
        .bind(org_id)
        .bind(asset_id)
        .execute(&mut *conn)
        .await?;
    let pinned: Vec<Uuid> = sqlx::query_scalar(DELETE_PINS_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_all(&mut *conn)
        .await?;
    sqlx::query(DELETE_SNAPSHOTS_SQL)
        .bind(org_id)
        .bind(asset_id)
        .execute(&mut *conn)
        .await?;

    // Every removed pin gets a job, even if another snapshot still pins the blob: under READ
    // COMMITTED two concurrent purges would each still see the other's pin and neither would
    // schedule one. The job keeps a blob that is still referenced (the pin FK raises 23503).
    let removed: BTreeSet<Uuid> = pinned.into_iter().collect();
    // One insert for all of them: the purge holds the org storage row here.
    let removed: Vec<Uuid> = removed.into_iter().collect();
    achilles_blobs::schedule_blob_reclaims(&mut *conn, org_id, &removed).await?;
    Ok(())
}

/// Maps a database error of a hook to the hook's error, using the shared retry rule
/// ([`achilles_db::is_retryable_error`]) the doc on `StorageHookError.is_retryable` states.
pub(crate) fn hook_failure(err: sqlx::Error) -> StorageHookError {
    let is_retryable = achilles_db::is_retryable_error(&err);
    StorageHookError {
        hook: HOOK,
        message: err.to_string(),
        is_retryable,
    }
}

/// Maps a CRDT error of a hook step to the hook's error. A database error keeps its retry class
/// (see `hook_failure`). Any other error is final, because a retry fails the same way.
pub(crate) fn hook_error(err: CrdtError) -> StorageHookError {
    match err {
        CrdtError::Db(err) => hook_failure(err),
        CrdtError::Hook(err) => err,
        other => StorageHookError {
            hook: HOOK,
            message: other.to_string(),
            is_retryable: false,
        },
    }
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use super::*;

    #[derive(Debug)]
    struct CodeError(&'static str);

    impl fmt::Display for CodeError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<Cow<'_, str>> {
            Some(Cow::Borrowed(self.0))
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn database_error(code: &'static str) -> sqlx::Error {
        sqlx::Error::Database(Box::new(CodeError(code)))
    }

    #[test]
    fn a_failover_is_retryable_and_a_data_refusal_is_final() {
        assert!(
            hook_failure(database_error("57P01")).is_retryable,
            "57P01 (admin shutdown / failover) clears on a fresh transaction"
        );
        assert!(
            !hook_failure(database_error("23514")).is_retryable,
            "23514 (check violation) refuses the data on every retry"
        );
    }

    #[test]
    fn a_crdt_error_is_final_and_names_the_hook() {
        assert_eq!(
            hook_error(CrdtError::SnapshotUnavailable),
            StorageHookError {
                hook: "crdt",
                message: "snapshot payload is not available".to_owned(),
                is_retryable: false,
            }
        );
    }

    #[test]
    fn a_hook_error_passes_through_unchanged() {
        let inner = StorageHookError {
            hook: "blobs",
            message: "reclaim refused".to_owned(),
            is_retryable: true,
        };
        assert_eq!(hook_error(CrdtError::Hook(inner.clone())), inner);
    }

    #[test]
    fn a_database_error_without_a_sql_state_is_retryable() {
        let err = hook_error(CrdtError::Db(sqlx::Error::PoolTimedOut));
        assert_eq!(err.hook, "crdt");
        assert!(
            err.is_retryable,
            "an exhausted pool clears on a fresh transaction"
        );
    }
}
