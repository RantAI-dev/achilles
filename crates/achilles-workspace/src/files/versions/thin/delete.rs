//! One deleting transaction: a small batch of one file's versions, judged again under the locks.

use std::time::Duration;

use achilles_audit::{Actor, AuditEvent, Outcome};
use achilles_core::workspace_hooks::LegalHoldGuard;
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use tokio::time::Instant;
use uuid::Uuid;

use super::FileVersionThinningCursor;
use super::rule::expired_versions;
use crate::error::WorkspaceError;
use crate::storage::failure::invariant;
use crate::storage::{
    OrgStorage, RefDelta, apply_ref_deltas, lock_org_storage, lock_organization_row, read_row,
};

/// The most versions one transaction deletes.
pub(super) const VERSIONS_PER_TRANSACTION: usize = 25;

/// `$1` is the lock limit. The work ends after it, and a statement that still runs then ends by
/// this timer. So the locks are free about twice the limit after the first request for them, which
/// is under the 5 s a person's request waits.
const TIMERS_SQL: &str = "SELECT set_config('statement_timeout', $1, true), \
     set_config('idle_in_transaction_session_timeout', $1, true)";

// `FOR UPDATE`, because a legal hold writer takes `FOR KEY SHARE` here, which no weaker lock makes
// wait until the versions are gone or kept. After a wait PostgreSQL judges the row as it is then.
const LOCK_FILE_SQL: &str = "SELECT current_file_version_id FROM workspace_assets \
     WHERE org_id = $1 AND id = $2 AND kind = 'file' AND trashed_at IS NULL FOR UPDATE";

/// Those of the versions `$4` that the rule deletes now, with their blobs.
const CHOOSE_SQL: &str = concat!(
    "SELECT g.id, g.version_number, g.blob_id, b.size, g.thumbnail_blob_id, t.size FROM (",
    expired_versions!("$1", "$2", "$3"),
    " AND r.id = ANY($4)) g \
     JOIN blobs b ON b.org_id = $1 AND b.id = g.blob_id \
     LEFT JOIN blobs t ON t.org_id = $1 AND t.id = g.thumbnail_blob_id \
     ORDER BY g.version_number"
);

const DELETE_SQL: &str = "DELETE FROM workspace_file_versions \
     WHERE org_id = $1 AND asset_id = $2 AND id = ANY($3)";

/// A version that goes: its id and number, its blob and thumbnail, each with its size.
type Chosen = (Uuid, i32, Uuid, i64, Option<Uuid>, Option<i64>);

/// How one transaction ended.
pub(super) enum Step {
    /// The batch is dealt with: this many versions went, and the rule keeps the others now.
    Done(u64),
    Held,
    /// The file is gone or in Trash, or the asset is no file.
    Leave,
}

/// Deletes the versions of `batch` that the rule still deletes. From the request for the file's
/// row to the commit it takes at most `lock_limit`, or nothing is deleted.
pub(super) async fn batch(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    file: FileVersionThinningCursor,
    batch: &[Uuid],
    lock_limit: Duration,
) -> Result<Step, WorkspaceError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    // Rounded up, and never zero, which would mean no timeout.
    let millis = lock_limit.as_micros().div_ceil(1_000).max(1);
    sqlx::query(TIMERS_SQL)
        .bind(millis.to_string())
        .execute(&mut *tx)
        .await?;
    if !lock_organization_row(&mut tx, file.org_id).await? {
        return Ok(Step::Leave);
    }
    // From before the request: the row can be ours for a while before this task hears of it.
    let deadline = Instant::now() + lock_limit;
    let work = under_the_file_lock(&mut tx, legal_hold, file, batch);
    let step = match tokio::time::timeout_at(deadline, work).await {
        // Tokio polls the work first, so work that is done too late still comes back as done.
        Ok(step) if Instant::now() < deadline => step?,
        _ => {
            return Err(WorkspaceError::Hook(invariant(
                "file version thinning ran past its lock limit",
            )));
        }
    };
    if matches!(step, Step::Done(deleted) if deleted > 0) {
        // Outside the limit, because no constraint or trigger here is deferred: it waits for no lock.
        tx.commit().await?;
    }
    Ok(step)
}

/// Takes the file's row, judges everything again and deletes what still goes, without committing.
async fn under_the_file_lock(
    tx: &mut PgConnection,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    file: FileVersionThinningCursor,
    batch: &[Uuid],
) -> Result<Step, WorkspaceError> {
    let FileVersionThinningCursor { org_id, asset_id } = file;
    let locked: Option<Option<Uuid>> = sqlx::query_scalar(LOCK_FILE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(current) = locked else {
        return Ok(Step::Leave);
    };
    // An error leaves through `?`: never "not held" for a question without an answer.
    let held = legal_hold.held(tx, org_id, "asset", &[asset_id]).await?;
    if held.contains(&asset_id) {
        return Ok(Step::Held);
    }
    let chosen: Vec<Chosen> = sqlx::query_as(CHOOSE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(current)
        .bind(batch)
        .fetch_all(&mut *tx)
        .await?;
    if chosen.is_empty() {
        return Ok(Step::Done(0));
    }
    // Before the delete, not after it: a cancelled upload holds the storage row while the foreign
    // key of its blob waits for the version rows. Not earlier either, because every upload of the
    // organization waits for this row until the commit.
    let before = lock_org_storage(tx, org_id).await?;
    let ids: Vec<Uuid> = chosen.iter().map(|(id, ..)| *id).collect();
    let gone = sqlx::query(DELETE_SQL)
        .bind(org_id)
        .bind(asset_id)
        .bind(ids.as_slice())
        .execute(&mut *tx)
        .await?
        .rows_affected();
    // The caller drops the transaction, so the rows that did go come back.
    if gone != chosen.len() as u64 {
        return Err(WorkspaceError::Hook(invariant(&format!(
            "file version thinning deleted {gone} of {} versions",
            chosen.len()
        ))));
    }
    give_back(tx, file, &chosen, before).await?;
    Ok(Step::Done(gone))
}

/// Takes the references of the deleted versions out of the ledger, which schedules the reclaim of
/// the blobs that reach zero, and writes the audit row. `before` is the organization's storage row,
/// which the caller has locked.
async fn give_back(
    tx: &mut PgConnection,
    file: FileVersionThinningCursor,
    chosen: &[Chosen],
    before: OrgStorage,
) -> Result<(), WorkspaceError> {
    let FileVersionThinningCursor { org_id, asset_id } = file;
    let deltas: Vec<RefDelta> = chosen
        .iter()
        .flat_map(|(_, _, blob, size, thumbnail, thumbnail_size)| {
            [Some((*blob, *size)), thumbnail.zip(*thumbnail_size)]
        })
        .flatten()
        .map(|(blob_id, size_bytes)| RefDelta {
            blob_id,
            size_bytes,
            live: -1,
            trashed: 0,
        })
        .collect();
    apply_ref_deltas(tx, org_id, &deltas).await?;
    let after = read_row(tx, org_id).await?;
    // A blob that a file in Trash still uses moves from one counter to the other, so the sum is
    // the bytes that are gone.
    let freed_bytes = (before.active_blob_bytes + before.trashed_blob_bytes)
        .saturating_sub(after.active_blob_bytes + after.trashed_blob_bytes);
    let numbers: Vec<i32> = chosen.iter().map(|(_, number, ..)| *number).collect();
    achilles_audit::record(
        tx,
        &AuditEvent {
            org_id: Some(org_id),
            actor: Actor::system(),
            request_id: None,
            action: "workspace.file_versions_thinned".to_owned(),
            object_type: Some("asset".to_owned()),
            object_id: Some(asset_id),
            outcome: Outcome::Succeeded,
            metadata: json!({
                "versionNumbers": numbers,
                "count": chosen.len(),
                "freedBytes": freed_bytes,
            }),
        },
    )
    .await?;
    Ok(())
}
