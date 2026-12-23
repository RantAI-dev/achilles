//! The worker's re-pin of superseded versions (plan item 27). A version that stopped being the head
//! while a blob was still uploading does not pin it yet. Each poll pins what has become ready.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_db::begin_request;
use tokio::sync::watch;
use uuid::Uuid;

use crate::compact::prepare::{self, READ_ONLY_SQL};
use crate::compact::{merge, pins, steps};
use crate::config::CompactionPolicy;
use crate::error::CrdtError;
use crate::extract::{CompactionExtractor, ExtractError};
use crate::store::CrdtStore;

const MINUTE: Duration = Duration::from_secs(60);
const DAY: Duration = Duration::from_secs(24 * 60 * 60);

const DUE_SQL: &str = "SELECT s.org_id, s.asset_id, s.id, a.kind, \
     EXTRACT(EPOCH FROM now() - COALESCE(s.superseded_at, now()))::float8 AS age_secs \
     FROM crdt_snapshots s \
     JOIN workspace_assets a ON a.org_id = s.org_id AND a.id = s.asset_id \
     WHERE s.repin_at <= now() AND a.kind = ANY($1::text[]) \
     ORDER BY s.repin_at, s.id LIMIT $2::bigint";

const LOCK_FLAGGED_SQL: &str = "SELECT id FROM crdt_snapshots \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3 \
     AND superseded_at IS NOT NULL AND repin_at IS NOT NULL FOR UPDATE";

/// A null wait clears the flag. A row that is no longer flagged stays as it is.
const SCHEDULE_SQL: &str = "UPDATE crdt_snapshots \
     SET repin_at = now() + make_interval(secs => $4::float8), updated_at = now() \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3 AND repin_at IS NOT NULL";

#[derive(sqlx::FromRow)]
struct Due {
    org_id: Uuid,
    asset_id: Uuid,
    id: Uuid,
    kind: String,
    age_secs: f64,
}

/// Checks one batch of due versions, oldest first. `true` when shutdown was signalled meanwhile.
pub(crate) async fn run(
    store: &CrdtStore,
    policy: &CompactionPolicy,
    shutdown: &watch::Receiver<bool>,
) -> bool {
    let kinds: Vec<String> = AssetKind::ALL
        .iter()
        .filter(|kind| store.extractors.contains_key(kind))
        .map(|kind| kind.as_str().to_owned())
        .collect();
    let due: Vec<Due> = match sqlx::query_as(DUE_SQL)
        .bind(kinds)
        .bind(policy.batch_size)
        .fetch_all(&store.pool)
        .await
    {
        Ok(due) => due,
        Err(err) => {
            tracing::error!(error = %err, "reading the versions to re-pin failed");
            return false;
        }
    };
    for version in &due {
        if *shutdown.borrow() {
            return true;
        }
        let age = Duration::try_from_secs_f64(version.age_secs.max(0.0)).unwrap_or(Duration::ZERO);
        let wait = next_check(age);
        if let Err(err) = repin(store, version, wait).await {
            tracing::error!(
                asset_id = %version.asset_id,
                snapshot_id = %version.id,
                error = %err,
                "re-pinning a version failed"
            );
            // One statement that holds no other lock, so it needs no head lock first.
            let scheduled = sqlx::query(SCHEDULE_SQL)
                .bind(version.org_id)
                .bind(version.asset_id)
                .bind(version.id)
                .bind(wait.as_secs_f64())
                .execute(&store.pool)
                .await;
            if let Err(err) = scheduled {
                tracing::error!(snapshot_id = %version.id, error = %err, "delaying a version failed");
            }
        }
    }
    false
}

/// Pins the ready blobs of one version, then clears its flag or sets the check `wait` from now.
async fn repin(store: &CrdtStore, version: &Due, wait: Duration) -> Result<(), CrdtError> {
    let blob_ids = referenced_blobs(store, version).await?;
    let (org, asset, id) = (version.org_id, version.asset_id, version.id);
    let mut tx = begin_request(&store.pool).await?;
    if !steps::lock_asset(&mut tx, org, asset).await?
        || steps::lock_head(&mut tx, org, asset).await?.is_none()
    {
        return Ok(tx.rollback().await?);
    }
    let flagged: Option<Uuid> = sqlx::query_scalar(LOCK_FLAGGED_SQL)
        .bind(org)
        .bind(asset)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
    if flagged.is_none() {
        return Ok(tx.rollback().await?);
    }
    let existing = pins::pinned_blobs(&mut tx, org, id).await?;
    let missing: BTreeSet<Uuid> = blob_ids.difference(&existing).copied().collect();
    let states = pins::classify(&mut tx, org, &missing).await?;
    pins::release_and_pin(
        &mut tx,
        store.releaser.as_ref(),
        org,
        asset,
        id,
        &states.ready,
    )
    .await?;
    sqlx::query(SCHEDULE_SQL)
        .bind(org)
        .bind(asset)
        .bind(id)
        .bind(states.pending.then_some(wait.as_secs_f64()))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// The blobs the version's content names, extracted outside any transaction on a blocking thread.
async fn referenced_blobs(store: &CrdtStore, version: &Due) -> Result<BTreeSet<Uuid>, CrdtError> {
    let extractor = AssetKind::parse(&version.kind)
        .and_then(|kind| store.extractors.get(&kind).cloned())
        .ok_or_else(|| {
            CrdtError::Extract(ExtractError(format!("no extractor for {}", version.kind)))
        })?;
    let bytes = content_of(store, version).await?;
    extract_blobs(extractor, bytes).await
}

/// The blob ids the snapshot `bytes` name, replayed and extracted on a blocking thread.
pub(super) async fn extract_blobs(
    extractor: Arc<dyn CompactionExtractor>,
    bytes: Vec<u8>,
) -> Result<BTreeSet<Uuid>, CrdtError> {
    tokio::task::spawn_blocking(move || {
        let doc = merge::replay(Some(&bytes), &[])?;
        Ok::<_, CrdtError>(extractor.extract(&doc)?.blob_ids)
    })
    .await
    .map_err(|err| CrdtError::Extract(ExtractError(format!("the extract task failed: {err}"))))?
}

async fn content_of(store: &CrdtStore, version: &Due) -> Result<Vec<u8>, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    sqlx::query(READ_ONLY_SQL).execute(&mut *tx).await?;
    let bytes = prepare::load_snapshot(&mut tx, store, version.org_id, version.id).await?;
    tx.commit().await?;
    Ok(bytes)
}

/// How long until the next check of a version superseded `age` ago. A cancelled ready upload is
/// reclaimed after an hour, so the first day stays well below that. No upload still runs after it.
fn next_check(age: Duration) -> Duration {
    if age < DAY {
        age.clamp(MINUTE, 30 * MINUTE)
    } else {
        360 * MINUTE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_next_check_follows_the_age_between_a_minute_and_half_an_hour_then_six_hours() {
        let second = Duration::from_secs(1);
        assert_eq!(next_check(Duration::ZERO), MINUTE);
        assert_eq!(next_check(59 * second), MINUTE);
        assert_eq!(next_check(8 * MINUTE), 8 * MINUTE);
        assert_eq!(next_check(30 * MINUTE), 30 * MINUTE);
        assert_eq!(next_check(DAY - second), 30 * MINUTE);
        assert_eq!(next_check(DAY), 360 * MINUTE);
        assert_eq!(next_check(365 * DAY), 360 * MINUTE);
    }
}
