//! One deleting transaction (plan item T10): a small batch of one document's versions, checked again
//! under the locks.

use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

use achilles_core::workspace_hooks::LegalHoldGuard;
use sqlx::{PgConnection, PgPool};
use tokio::time::Instant;
use uuid::Uuid;

use super::find::{self, Document};
use crate::compact::steps;
use crate::error::CrdtError;
use crate::lock_order::lock_organization;
use crate::versions::retention::SupersededVersion;

/// The most versions one transaction deletes.
pub(super) const VERSIONS_PER_TRANSACTION: usize = 25;

/// The most pins one transaction deletes, unless a single version has more.
const PINS_PER_TRANSACTION: i64 = 500;

/// `$1` is the lock limit. Work under the head lock ends after it and a statement still running then
/// ends by this timer: the head is free about twice the limit after its grant, under an edit's 5 s.
const TIMERS_SQL: &str = "SELECT set_config('lock_timeout', '5s', true), \
     set_config('statement_timeout', $1, true), \
     set_config('idle_in_transaction_session_timeout', $1, true)";

// Not the `FOR SHARE` of `steps::lock_asset`: a legal hold writer takes `FOR KEY SHARE` here, which
// only `FOR UPDATE` makes wait until the versions are gone or kept.
const LOCK_ASSET_SQL: &str =
    "SELECT 1 FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE";

const RETENTION_SQL: &str = "SELECT keep_all_hours, keep_daily_days, keep_weekly_days \
     FROM crdt_version_retention WHERE org_id = $1";

const LOCK_VERSIONS_SQL: &str = "SELECT id, kind, \
     (extract(epoch FROM superseded_at) * 1000000)::bigint \
     FROM crdt_snapshots WHERE org_id = $1 AND asset_id = $2 AND id = ANY($3) \
     ORDER BY id FOR UPDATE";

const PIN_COUNTS_SQL: &str = "SELECT snapshot_id, count(*) FROM crdt_snapshot_blob_pins \
     WHERE org_id = $1 AND snapshot_id = ANY($2) GROUP BY snapshot_id";

const DELETE_PINS_SQL: &str = "DELETE FROM crdt_snapshot_blob_pins \
     WHERE org_id = $1 AND snapshot_id = ANY($2) RETURNING blob_id";

const DELETE_VERSIONS_SQL: &str = "DELETE FROM crdt_snapshots \
     WHERE org_id = $1 AND asset_id = $2 AND id = ANY($3) \
     AND kind = 'checkpoint' AND superseded_at IS NOT NULL";

const STILL_PINNED_SQL: &str = "SELECT DISTINCT blob_id FROM crdt_snapshot_blob_pins \
     WHERE org_id = $1 AND asset_id = $2 AND blob_id = ANY($3)";

/// How one transaction ended.
pub(super) enum Step {
    /// Committed. The first `taken` versions of the batch are dealt with: `deleted` of them went and
    /// the others are no candidates any more.
    Done {
        deleted: u64,
        taken: usize,
    },
    Held,
    /// The document is gone, or its organization's setting changed. A later pass judges it anew.
    Leave,
}

/// Deletes the oldest versions of `batch` that are still what the pass found them to be. From the
/// request for the head to the commit it takes at most `lock_limit`, or nothing is deleted.
pub(super) async fn batch(
    pool: &PgPool,
    legal_hold: &dyn LegalHoldGuard<PgConnection>,
    document: &Document,
    batch: &[SupersededVersion],
    lock_limit: Duration,
) -> Result<Step, CrdtError> {
    let (org, asset) = (document.cursor.org_id, document.cursor.asset_id);
    let mut tx = achilles_db::begin_request(pool).await?;
    // Rounded up, and never zero, which would mean no timeout.
    let millis = lock_limit.as_micros().div_ceil(1_000).max(1);
    sqlx::query(TIMERS_SQL)
        .bind(millis.to_string())
        .execute(&mut *tx)
        .await?;
    if !lock_organization(&mut tx, org).await? {
        return Ok(Step::Leave);
    }
    let locked: Option<i32> = sqlx::query_scalar(LOCK_ASSET_SQL)
        .bind(org)
        .bind(asset)
        .fetch_optional(&mut *tx)
        .await?;
    if locked.is_none() {
        return Ok(Step::Leave);
    }
    // Asked again under the asset lock. An error leaves through `?`: never "not held" for a failed
    // check.
    let held = legal_hold.held(&mut tx, org, "asset", &[asset]).await?;
    if held.contains(&asset) {
        return Ok(Step::Held);
    }
    // From before the request: the head can be ours for a while before this task hears of it.
    let deadline = Instant::now() + lock_limit;
    let Some(head) = steps::lock_head(&mut tx, org, asset).await? else {
        return Ok(Step::Leave);
    };
    let work = under_head_lock(&mut tx, document, batch, head.current_snapshot_id);
    let step = tokio::time::timeout_at(deadline, work).await;
    // Tokio polls the work first, so work that is done too late still comes back as done.
    let step = match step {
        Ok(step) if Instant::now() < deadline => step?,
        _ => {
            return Err(CrdtError::Db(sqlx::Error::Protocol(
                "version thinning ran past its lock limit".to_owned(),
            )));
        }
    };
    if matches!(step, Step::Done { deleted, .. } if deleted > 0) {
        tx.commit().await?;
    }
    Ok(step)
}

/// Reads the batch again under the head lock and deletes what still goes, without committing.
/// `current` is the snapshot the head points to.
async fn under_head_lock(
    tx: &mut PgConnection,
    document: &Document,
    batch: &[SupersededVersion],
    current: Option<Uuid>,
) -> Result<Step, CrdtError> {
    let (org, asset) = (document.cursor.org_id, document.cursor.asset_id);
    let setting: Option<(i32, i32, i32)> = sqlx::query_as(RETENTION_SQL)
        .bind(org)
        .fetch_optional(&mut *tx)
        .await?;
    if find::retention(setting) != document.rule {
        return Ok(Step::Leave);
    }

    let ids: Vec<Uuid> = batch.iter().map(|version| version.id).collect();
    let rows: Vec<(Uuid, String, Option<i64>)> = sqlx::query_as(LOCK_VERSIONS_SQL)
        .bind(org)
        .bind(asset)
        .bind(ids.as_slice())
        .fetch_all(&mut *tx)
        .await?;
    let rows: HashMap<Uuid, (String, Option<i64>)> = rows
        .into_iter()
        .map(|(id, kind, superseded_at)| (id, (kind, superseded_at)))
        .collect();
    let pins: Vec<(Uuid, i64)> = sqlx::query_as(PIN_COUNTS_SQL)
        .bind(org)
        .bind(ids.as_slice())
        .fetch_all(&mut *tx)
        .await?;
    let pins: HashMap<Uuid, i64> = pins.into_iter().collect();

    let mut going = Vec::new();
    let mut going_pins = 0;
    let mut taken = batch.len();
    for (position, seen) in batch.iter().enumerate() {
        let now = rows.get(&seen.id);
        if !still_goes(seen, now, current) {
            continue;
        }
        let of_version = pins.get(&seen.id).copied().unwrap_or(0);
        if !going.is_empty() && going_pins + of_version > PINS_PER_TRANSACTION {
            taken = position;
            break;
        }
        going_pins += of_version;
        going.push(seen.id);
    }
    if going.is_empty() {
        return Ok(Step::Done { deleted: 0, taken });
    }
    delete(tx, org, asset, &going).await?;
    Ok(Step::Done {
        deleted: going.len() as u64,
        taken,
    })
}

/// Whether the locked row `now` of a version is still the candidate the pass saw: not named, not
/// the head's again, and not superseded anew since, which would restart its age.
fn still_goes(
    seen: &SupersededVersion,
    now: Option<&(String, Option<i64>)>,
    current: Option<Uuid>,
) -> bool {
    now.is_some_and(|(kind, superseded_at)| {
        kind == "checkpoint" && *superseded_at == Some(seen.superseded_at_micros)
    }) && current != Some(seen.id)
}

/// Deletes the pins and rows of `versions` and schedules the reclaim of the blobs the document let go.
///
/// It locks no `workspace_org_storage` row, so a running upload holds up neither this pass nor the
/// people typing behind its head lock. That cannot deadlock with a `blob.reclaim` only while all of
/// this stays true: the transaction never calls the reservation releaser, `apply_ref_delta` or
/// anything else that touches `workspace_org_storage`, `workspace_upload_reservations` or `blobs`;
/// it never runs inside the transaction of a compaction or a restore; and it holds the head only for
/// a bounded number of versions and pins, under [`TIMERS_SQL`].
async fn delete(
    conn: &mut PgConnection,
    org: Uuid,
    asset: Uuid,
    versions: &[Uuid],
) -> Result<(), CrdtError> {
    let dropped: Vec<Uuid> = sqlx::query_scalar(DELETE_PINS_SQL)
        .bind(org)
        .bind(versions)
        .fetch_all(&mut *conn)
        .await?;
    let gone = sqlx::query(DELETE_VERSIONS_SQL)
        .bind(org)
        .bind(asset)
        .bind(versions)
        .execute(&mut *conn)
        .await?
        .rows_affected();
    // The caller drops the transaction, so the pins come back with the rows.
    if gone != versions.len() as u64 {
        return Err(CrdtError::Db(sqlx::Error::Protocol(format!(
            "version thinning deleted {gone} of {} versions",
            versions.len()
        ))));
    }
    let mut dropped: BTreeSet<Uuid> = dropped.into_iter().collect();
    if dropped.is_empty() {
        return Ok(());
    }
    // The pins of a document change only under its head lock, so this cannot race. Pins of other
    // documents are not asked about: their 23503 keeps the blob (see `compact::pins`).
    let kept: Vec<Uuid> = sqlx::query_scalar(STILL_PINNED_SQL)
        .bind(org)
        .bind(asset)
        .bind(dropped.iter().copied().collect::<Vec<Uuid>>())
        .fetch_all(&mut *conn)
        .await?;
    for blob in kept {
        dropped.remove(&blob);
    }
    // In id order, as every batch of one transaction is one set. One statement for all of them: the
    // head is locked.
    let dropped: Vec<Uuid> = dropped.into_iter().collect();
    achilles_blobs::schedule_blob_reclaims(conn, org, &dropped).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_checkpoint_the_pass_saw_goes() {
        let seen = SupersededVersion {
            id: Uuid::from_u128(1),
            superseded_at_micros: 100,
        };
        let row = |kind: &str, at| Some((kind.to_owned(), at));
        let other = Some(Uuid::from_u128(2));
        assert!(still_goes(
            &seen,
            row("checkpoint", Some(100)).as_ref(),
            other
        ));
        assert!(!still_goes(&seen, row("named", Some(100)).as_ref(), other));
        // Superseded anew: its age starts again.
        assert!(!still_goes(
            &seen,
            row("checkpoint", Some(101)).as_ref(),
            other
        ));
        assert!(!still_goes(&seen, row("checkpoint", None).as_ref(), other));
        assert!(!still_goes(
            &seen,
            row("checkpoint", Some(100)).as_ref(),
            Some(seen.id)
        ));
        assert!(!still_goes(&seen, None, other));
    }
}
