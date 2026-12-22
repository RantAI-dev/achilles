//! The read phase of a compaction (plan items 18, 19, 24 and 25a). One REPEATABLE READ, READ ONLY
//! transaction reads the asset, the head, the current snapshot and the pending updates, so they all
//! come from one point in time. The transaction ends before the merge, so the extractor never runs
//! inside a transaction.

use std::collections::BTreeSet;

use achilles_core::asset_kind::AssetKind;
use achilles_db::begin_request;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::codec;
use crate::compact::merge;
use crate::compact::{CompactKind, CompactOutcome, MergePlan, Prepared, PromotePlan, RepinPlan};
use crate::config::CrdtConfig;
use crate::error::CrdtError;
use crate::extract::CompactionExtractor;
use crate::snapshot::snapshot_meta;
use crate::store::CrdtStore;

pub(crate) const READ_ONLY_SQL: &str = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY";

const ASSET_SQL: &str = "SELECT org_id, kind FROM workspace_assets WHERE id = $1";

/// The head and the kind of its current snapshot. The snapshot is joined, so both come from the
/// same read.
const HEAD_SQL: &str = "SELECT h.generation, h.last_seq, h.compacted_seq, h.current_snapshot_id, \
     h.pins_incomplete, s.kind FROM crdt_heads h \
     LEFT JOIN crdt_snapshots s ON s.org_id = h.org_id AND s.id = h.current_snapshot_id \
     WHERE h.org_id = $1 AND h.asset_id = $2";

const UPDATES_SQL: &str = "SELECT seq, payload FROM crdt_updates \
     WHERE org_id = $1 AND asset_id = $2 AND generation = $3 AND seq > $4 AND seq <= $5 \
     ORDER BY seq";

/// The kind of a head's current snapshot, as the route needs it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Current {
    /// The head has no snapshot.
    None,
    /// The current snapshot is `working`. A checkpoint promotes it.
    Working,
    /// The current snapshot is `checkpoint` or `named`. A compaction keeps it.
    Kept,
}

impl Current {
    /// The state of the `kind` column of the head's current snapshot, `None` when it has none.
    fn of(kind: Option<&str>) -> Self {
        match kind {
            None => Self::None,
            Some("working") => Self::Working,
            Some(_) => Self::Kept,
        }
    }
}

/// What the route of a compaction is, given what the head holds (plan items 18, 24 and 25a).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// Pending updates exist: merge them into a new snapshot.
    Merge,
    /// No pending update, and a referenced blob is still unpinned: re-extract the current snapshot.
    Repin,
    /// No pending update and a checkpoint. A `working` snapshot is promoted, and `repin` says the
    /// pins are incomplete too, so the same transaction re-pins it. A kept snapshot only loses its
    /// `dirty_since`.
    Promote { repin: bool },
    /// Nothing to write.
    NothingToDo,
}

/// Chooses the route. Pending updates always merge. Without them, a checkpoint of a `working` head
/// promotes it, even while its pins are incomplete. The re-pin route serves the worker (`Working`)
/// and a checkpoint of a `checkpoint` or `named` head.
pub(crate) fn route(
    kind: CompactKind,
    has_updates: bool,
    pins_incomplete: bool,
    current: Current,
) -> Route {
    if has_updates {
        return Route::Merge;
    }
    match (kind, current) {
        (_, Current::None) => Route::NothingToDo,
        (CompactKind::Checkpoint, Current::Working) => Route::Promote {
            repin: pins_incomplete,
        },
        (_, Current::Working | Current::Kept) if pins_incomplete => Route::Repin,
        (CompactKind::Working, _) => Route::NothingToDo,
        (CompactKind::Checkpoint, Current::Kept) => Route::Promote { repin: false },
    }
}

/// One head row as prepare reads it.
#[derive(Debug, Clone, Copy)]
pub(crate) struct HeadRead {
    pub(crate) org_id: Uuid,
    pub(crate) generation: i64,
    pub(crate) last_seq: i64,
    pub(crate) compacted_seq: i64,
    pub(crate) current_snapshot_id: Option<Uuid>,
    pins_incomplete: bool,
    current: Current,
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
        head.current,
    );
    let base = match (chosen, head.current_snapshot_id) {
        (Route::Merge | Route::Repin | Route::Promote { repin: true }, Some(snapshot_id)) => {
            Some(load_snapshot(&mut tx, store, org_id, snapshot_id).await?)
        }
        _ => None,
    };
    tx.commit().await?;

    match chosen {
        Route::NothingToDo => Ok(Prepared::Nothing(CompactOutcome::NothingToDo)),
        Route::Promote { repin } => {
            let Some(snapshot_id) = head.current_snapshot_id else {
                return Ok(Prepared::Nothing(CompactOutcome::NothingToDo));
            };
            let blob_ids = if repin {
                Some(referenced_blobs(extractor.as_ref(), base.as_deref())?)
            } else {
                None
            };
            Ok(Prepared::Promote(PromotePlan {
                org_id,
                asset_id,
                generation: head.generation,
                compacted_seq: head.compacted_seq,
                snapshot_id,
                repin: blob_ids,
            }))
        }
        Route::Repin => {
            let Some(snapshot_id) = head.current_snapshot_id else {
                return Ok(Prepared::Nothing(CompactOutcome::NothingToDo));
            };
            let blob_ids = referenced_blobs(extractor.as_ref(), base.as_deref())?;
            Ok(Prepared::Repin(RepinPlan {
                org_id,
                asset_id,
                generation: head.generation,
                compacted_seq: head.compacted_seq,
                snapshot_id,
                blob_ids,
            }))
        }
        Route::Merge => {
            let input = MergeInput {
                head,
                asset_id,
                asset_kind,
                kind,
                base,
                updates,
            };
            build_merge(&input, extractor.as_ref(), &store.config).map(Prepared::Merge)
        }
    }
}

/// What a merge reads, so that it can also run on a blocking thread.
pub(crate) struct MergeInput {
    pub(crate) head: HeadRead,
    pub(crate) asset_id: Uuid,
    pub(crate) asset_kind: AssetKind,
    pub(crate) kind: CompactKind,
    pub(crate) base: Option<Vec<u8>>,
    pub(crate) updates: Vec<(i64, Vec<u8>)>,
}

/// Merges the pending updates of `input` and extracts the content. It touches no database.
pub(crate) fn build_merge(
    input: &MergeInput,
    extractor: &dyn CompactionExtractor,
    config: &CrdtConfig,
) -> Result<MergePlan, CrdtError> {
    let head = &input.head;
    let payloads: Vec<&[u8]> = input
        .updates
        .iter()
        .map(|(_, bytes)| bytes.as_slice())
        .collect();
    let merged_bytes = to_i64(payloads.iter().map(|bytes| bytes.len()).sum::<usize>());
    let doc = merge::replay(input.base.as_deref(), &payloads)?;
    let encoded = merge::encode(&doc, config.max_snapshot_bytes)?;
    let extracted = extractor.extract(&doc)?;
    let stored = merge::compress(&encoded, config.zstd_level)?;
    Ok(MergePlan {
        org_id: head.org_id,
        asset_id: input.asset_id,
        asset_kind: input.asset_kind,
        kind: input.kind,
        generation: head.generation,
        compacted_seq: head.compacted_seq,
        current_snapshot_id: head.current_snapshot_id,
        last_seq: head.last_seq,
        merged_count: to_i64(input.updates.len()),
        merged_bytes,
        snapshot_id: Uuid::now_v7(),
        size_bytes: to_i64(stored.len()),
        sha256: codec::digest(&stored),
        stored,
        blob_ids: extracted.blob_ids,
    })
}

/// The blob ids the content of `base` references, as the extractor reads them (plan item 25a).
fn referenced_blobs(
    extractor: &dyn CompactionExtractor,
    base: Option<&[u8]>,
) -> Result<BTreeSet<Uuid>, CrdtError> {
    let doc = merge::replay(base, &[])?;
    Ok(extractor.extract(&doc)?.blob_ids)
}

/// The asset's org and kind. `None` when no asset has `asset_id`.
pub(crate) async fn asset_of(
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

/// The columns of `HEAD_SQL`: the head's generation, last seq, compacted seq, current snapshot id
/// and pins flag, then the kind of that snapshot.
type HeadColumns = (i64, i64, i64, Option<Uuid>, bool, Option<String>);

pub(crate) async fn head_of(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Option<HeadRead>, CrdtError> {
    let row: Option<HeadColumns> = sqlx::query_as(HEAD_SQL)
        .bind(org_id)
        .bind(asset_id)
        .fetch_optional(conn)
        .await?;
    Ok(row.map(
        |(generation, last_seq, compacted_seq, current_snapshot_id, pins_incomplete, kind)| {
            HeadRead {
                org_id,
                generation,
                last_seq,
                compacted_seq,
                current_snapshot_id,
                pins_incomplete,
                current: Current::of(kind.as_deref()),
            }
        },
    ))
}

/// The updates of the head's generation with `C < seq <= L`, ascending.
pub(crate) async fn pending_updates(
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
pub(crate) async fn load_snapshot(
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
pub(crate) fn to_i64(n: impl TryInto<i64>) -> i64 {
    n.try_into().unwrap_or(i64::MAX)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn pending_updates_always_merge() {
        for kind in [CompactKind::Working, CompactKind::Checkpoint] {
            for current in [Current::None, Current::Working, Current::Kept] {
                assert_eq!(route(kind, true, false, current), Route::Merge);
                assert_eq!(route(kind, true, true, current), Route::Merge);
            }
        }
    }

    #[test]
    fn a_checkpoint_of_a_working_head_promotes_it_with_or_without_incomplete_pins() {
        assert_eq!(
            route(CompactKind::Checkpoint, false, false, Current::Working),
            Route::Promote { repin: false }
        );
        assert_eq!(
            route(CompactKind::Checkpoint, false, true, Current::Working),
            Route::Promote { repin: true }
        );
    }

    #[test]
    fn an_incomplete_pin_set_repins_for_the_worker_and_for_a_kept_snapshot() {
        assert_eq!(
            route(CompactKind::Working, false, true, Current::Working),
            Route::Repin
        );
        assert_eq!(
            route(CompactKind::Working, false, true, Current::Kept),
            Route::Repin
        );
        assert_eq!(
            route(CompactKind::Checkpoint, false, true, Current::Kept),
            Route::Repin
        );
    }

    #[test]
    fn a_head_without_pins_or_updates_writes_nothing_but_a_kept_promote() {
        for kind in [CompactKind::Working, CompactKind::Checkpoint] {
            assert_eq!(route(kind, false, true, Current::None), Route::NothingToDo);
        }
        assert_eq!(
            route(CompactKind::Working, false, false, Current::Working),
            Route::NothingToDo
        );
        assert_eq!(
            route(CompactKind::Working, false, false, Current::Kept),
            Route::NothingToDo
        );
        assert_eq!(
            route(CompactKind::Checkpoint, false, false, Current::Kept),
            Route::Promote { repin: false }
        );
    }

    #[test]
    fn current_reads_the_snapshot_kind_column() {
        assert_eq!(Current::of(None), Current::None);
        assert_eq!(Current::of(Some("working")), Current::Working);
        assert_eq!(Current::of(Some("checkpoint")), Current::Kept);
        assert_eq!(Current::of(Some("named")), Current::Kept);
    }

    #[test]
    fn counts_and_lengths_convert_without_a_panic() {
        assert_eq!(to_i64(7_usize), 7);
        assert_eq!(to_i64(u64::MAX), i64::MAX);
    }
}
