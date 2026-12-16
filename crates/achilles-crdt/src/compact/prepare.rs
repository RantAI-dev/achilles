//! The read phase of a compaction (plan items 18, 19 and 25a). One REPEATABLE READ, READ ONLY
//! transaction reads the asset, the head, the current snapshot and the pending updates, so they all
//! come from one point in time. The transaction ends before the merge, so the extractor never runs
//! inside a transaction.

use achilles_core::asset_kind::AssetKind;
use achilles_db::begin_request;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::codec;
use crate::compact::merge;
use crate::compact::{CompactKind, CompactOutcome, MergePlan, Prepared, PromotePlan, RepinPlan};
use crate::error::CrdtError;
use crate::snapshot::snapshot_meta;
use crate::store::CrdtStore;

const READ_ONLY_SQL: &str = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY";

const ASSET_SQL: &str = "SELECT org_id, kind FROM workspace_assets WHERE id = $1";

const HEAD_SQL: &str = "SELECT generation, last_seq, compacted_seq, current_snapshot_id, \
     pins_incomplete FROM crdt_heads WHERE org_id = $1 AND asset_id = $2";

const UPDATES_SQL: &str = "SELECT seq, payload FROM crdt_updates \
     WHERE org_id = $1 AND asset_id = $2 AND generation = $3 AND seq > $4 AND seq <= $5 \
     ORDER BY seq";

/// What the route of a compaction is, given what the head holds (plan items 18 and 25a).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// Pending updates exist: merge them into a new snapshot.
    Merge,
    /// No pending update, but a referenced blob is still unpinned: re-extract the current snapshot.
    Repin,
    /// No pending update and a checkpoint: promote a `working` head, or clear `dirty_since`.
    Promote,
    /// Nothing to write.
    NothingToDo,
}

/// Chooses the route. Pending updates always merge. Without them, an incomplete pin set repins
/// before anything else, because that is the work the head still owes.
pub(crate) fn route(
    kind: CompactKind,
    has_updates: bool,
    pins_incomplete: bool,
    has_snapshot: bool,
) -> Route {
    if has_updates {
        return Route::Merge;
    }
    if pins_incomplete && has_snapshot {
        return Route::Repin;
    }
    match kind {
        CompactKind::Working => Route::NothingToDo,
        CompactKind::Checkpoint if has_snapshot => Route::Promote,
        CompactKind::Checkpoint => Route::NothingToDo,
    }
}

/// One head row as prepare reads it.
#[derive(Debug, Clone, Copy)]
struct HeadRead {
    org_id: Uuid,
    generation: i64,
    last_seq: i64,
    compacted_seq: i64,
    current_snapshot_id: Option<Uuid>,
    pins_incomplete: bool,
}

/// Reads, routes and builds the plan of one compaction of `asset_id`.
pub(crate) async fn prepare(
    store: &CrdtStore,
    asset_id: Uuid,
    kind: CompactKind,
) -> Result<Prepared, CrdtError> {
    let mut tx = begin_request(&store.pool).await?;
    sqlx::query(READ_ONLY_SQL).execute(&mut *tx).await?;

    let Some((org_id, asset_kind)) = asset_of(&mut tx, asset_id).await? else {
        return Ok(Prepared::Nothing(CompactOutcome::Gone));
    };
    let Some(head) = head_of(&mut tx, org_id, asset_id).await? else {
        return Ok(Prepared::Nothing(CompactOutcome::NothingToDo));
    };
    let extractor = store
        .extractors
        .get(&asset_kind)
        .cloned()
        .ok_or(CrdtError::NoExtractor(asset_kind))?;

    let updates = if head.last_seq > head.compacted_seq {
        pending_updates(&mut tx, &head, asset_id).await?
    } else {
        Vec::new()
    };
    let chosen = route(
        kind,
        !updates.is_empty(),
        head.pins_incomplete,
        head.current_snapshot_id.is_some(),
    );
    let base = match (chosen, head.current_snapshot_id) {
        (Route::Merge | Route::Repin, Some(snapshot_id)) => {
            Some(load_snapshot(&mut tx, store, org_id, snapshot_id).await?)
        }
        _ => None,
    };
    tx.commit().await?;

    match chosen {
        Route::NothingToDo => Ok(Prepared::Nothing(CompactOutcome::NothingToDo)),
        Route::Promote => Ok(match head.current_snapshot_id {
            Some(snapshot_id) => Prepared::Promote(PromotePlan {
                org_id,
                asset_id,
                generation: head.generation,
                compacted_seq: head.compacted_seq,
                snapshot_id,
            }),
            None => Prepared::Nothing(CompactOutcome::NothingToDo),
        }),
        Route::Repin => {
            let Some(snapshot_id) = head.current_snapshot_id else {
                return Ok(Prepared::Nothing(CompactOutcome::NothingToDo));
            };
            let doc = merge::replay(base.as_deref(), &[])?;
            let extracted = extractor.extract(&doc)?;
            Ok(Prepared::Repin(RepinPlan {
                org_id,
                asset_id,
                generation: head.generation,
                compacted_seq: head.compacted_seq,
                snapshot_id,
                blob_ids: extracted.blob_ids,
            }))
        }
        Route::Merge => {
            let payloads: Vec<&[u8]> = updates.iter().map(|(_, bytes)| bytes.as_slice()).collect();
            let merged_bytes = to_i64(payloads.iter().map(|bytes| bytes.len()).sum::<usize>());
            let doc = merge::replay(base.as_deref(), &payloads)?;
            let encoded = merge::encode(&doc, store.config.max_snapshot_bytes)?;
            let extracted = extractor.extract(&doc)?;
            let stored = merge::compress(&encoded, store.config.zstd_level)?;
            Ok(Prepared::Merge(MergePlan {
                org_id,
                asset_id,
                asset_kind,
                kind,
                generation: head.generation,
                compacted_seq: head.compacted_seq,
                current_snapshot_id: head.current_snapshot_id,
                last_seq: head.last_seq,
                merged_count: to_i64(updates.len()),
                merged_bytes,
                snapshot_id: Uuid::now_v7(),
                size_bytes: to_i64(stored.len()),
                sha256: codec::digest(&stored),
                stored,
                blob_ids: extracted.blob_ids,
            }))
        }
    }
}

/// The asset's org and kind. `None` when no asset has `asset_id`.
async fn asset_of(
    conn: &mut PgConnection,
    asset_id: Uuid,
) -> Result<Option<(Uuid, AssetKind)>, CrdtError> {
    let row: Option<(Uuid, String)> = sqlx::query_as(ASSET_SQL)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    let Some((org_id, kind)) = row else {
        return Ok(None);
    };
    let kind = AssetKind::parse(&kind).ok_or_else(|| {
        CrdtError::Db(sqlx::Error::Protocol(format!("unknown asset kind {kind}")))
    })?;
    Ok(Some((org_id, kind)))
}

async fn head_of(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Option<HeadRead>, CrdtError> {
    let row: Option<(i64, i64, i64, Option<Uuid>, bool)> = sqlx::query_as(HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(
        |(generation, last_seq, compacted_seq, current_snapshot_id, pins_incomplete)| HeadRead {
            org_id,
            generation,
            last_seq,
            compacted_seq,
            current_snapshot_id,
            pins_incomplete,
        },
    ))
}

/// The updates of the head's generation with `C < seq <= L`, ascending.
async fn pending_updates(
    conn: &mut PgConnection,
    head: &HeadRead,
    asset_id: Uuid,
) -> Result<Vec<(i64, Vec<u8>)>, CrdtError> {
    let rows: Vec<(i64, Vec<u8>)> = sqlx::query_as(UPDATES_SQL)
        .bind(head.org_id)
        .bind(asset_id)
        .bind(head.generation)
        .bind(head.compacted_seq)
        .bind(head.last_seq)
        .fetch_all(conn)
        .await?;
    Ok(rows)
}

/// The decompressed bytes of the snapshot `snapshot_id`, checked and bounded by the store's limits.
async fn load_snapshot(
    conn: &mut PgConnection,
    store: &CrdtStore,
    org_id: Uuid,
    snapshot_id: Uuid,
) -> Result<Vec<u8>, CrdtError> {
    let meta = snapshot_meta(conn, org_id, snapshot_id).await?;
    let stored = store.snapshots.get(conn, &meta).await?;
    codec::decompress(&stored, store.config.max_snapshot_bytes)
}

/// A count or a byte length as the `bigint` columns hold it.
fn to_i64(n: impl TryInto<i64>) -> i64 {
    n.try_into().unwrap_or(i64::MAX)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn pending_updates_always_merge() {
        for kind in [CompactKind::Working, CompactKind::Checkpoint] {
            assert_eq!(route(kind, true, false, false), Route::Merge);
            assert_eq!(route(kind, true, true, true), Route::Merge);
        }
    }

    #[test]
    fn an_incomplete_pin_set_repins_when_there_is_a_snapshot_to_repin() {
        for kind in [CompactKind::Working, CompactKind::Checkpoint] {
            assert_eq!(route(kind, false, true, true), Route::Repin);
            assert_eq!(route(kind, false, true, false), Route::NothingToDo);
        }
    }

    #[test]
    fn working_without_updates_does_nothing_and_checkpoint_promotes_only_with_a_snapshot() {
        assert_eq!(
            route(CompactKind::Working, false, false, true),
            Route::NothingToDo
        );
        assert_eq!(
            route(CompactKind::Checkpoint, false, false, true),
            Route::Promote
        );
        assert_eq!(
            route(CompactKind::Checkpoint, false, false, false),
            Route::NothingToDo
        );
    }

    #[test]
    fn counts_and_lengths_convert_without_a_panic() {
        assert_eq!(to_i64(7_usize), 7);
        assert_eq!(to_i64(u64::MAX), i64::MAX);
    }
}
