//! The read and merge that naming the live state and restoring share (plan P3): a transaction reads
//! the head, its snapshot and the pending updates, and the merge runs on a blocking thread.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use sqlx::PgConnection;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::{VersionError, VersionScope};
use crate::INITIAL_GENERATION;
use crate::compact::prepare::{self, HeadRead, MergeInput, READ_ONLY_SQL};
use crate::compact::{CompactKind, MergePlan, merge};
use crate::error::CrdtError;
use crate::extract::{CompactionExtractor, ExtractError};
use crate::store::CrdtStore;

/// What the read saw: the head values the write phase compares under the head lock, and the content.
pub(super) struct LiveState {
    pub(super) generation: i64,
    pub(super) compacted_seq: i64,
    pub(super) current: Option<Uuid>,
    /// Whether the asset had no head row yet.
    pub(super) headless: bool,
    pub(super) content: Content,
}

pub(super) enum Content {
    /// Nothing pending: the head's snapshot is the live state.
    Settled(Uuid),
    /// Nothing pending and no snapshot: the empty document, compressed.
    Blank(Vec<u8>),
    /// The pending updates merged into a new checkpoint.
    Merged(Box<MergePlan>),
}

pub(super) type Merge = (MergeInput, Arc<dyn CompactionExtractor>);

/// A merge on its blocking thread.
pub(super) type Merging = JoinHandle<Result<MergePlan, CrdtError>>;

/// What a checkpoint merge of `head` needs, read on the caller's transaction. `None` when nothing is
/// pending.
pub(super) async fn pending_of(
    store: &CrdtStore,
    conn: &mut PgConnection,
    asset_id: Uuid,
    asset_kind: AssetKind,
    head: HeadRead,
) -> Result<Option<Merge>, VersionError> {
    if head.last_seq <= head.compacted_seq {
        return Ok(None);
    }
    let extractor = store
        .extractors
        .get(&asset_kind)
        .cloned()
        .ok_or(CrdtError::NoExtractor(asset_kind))?;
    let updates = prepare::pending_updates(conn, &head, asset_id).await?;
    let base = match head.current_snapshot_id {
        Some(id) => Some(prepare::load_snapshot(conn, store, head.org_id, id).await?),
        None => None,
    };
    let input = MergeInput {
        head,
        asset_id,
        asset_kind,
        kind: CompactKind::Checkpoint,
        base,
        updates,
    };
    Ok(Some((input, extractor)))
}

pub(super) fn start_merge(store: &CrdtStore, (input, extractor): Merge) -> Merging {
    let config = store.config.clone();
    tokio::task::spawn_blocking(move || prepare::build_merge(&input, extractor.as_ref(), &config))
}

/// The result of a merge. The handle stays with the caller, so a caller that stops waiting can still
/// wait for the thread to end.
pub(super) async fn merged(merging: &mut Merging) -> Result<MergePlan, CrdtError> {
    merging
        .await
        .map_err(|err| CrdtError::Extract(ExtractError(format!("the merge task failed: {err}"))))?
}

/// The transaction of [`read`]: the head, and what a merge needs when updates are pending.
async fn load(
    store: &CrdtStore,
    scope: &VersionScope,
) -> Result<(Option<HeadRead>, Option<Merge>), VersionError> {
    let asset_id = scope.asset_id;
    let mut tx = achilles_db::begin_request(&store.pool)
        .await
        .map_err(CrdtError::from)?;
    sqlx::query(READ_ONLY_SQL)
        .execute(&mut *tx)
        .await
        .map_err(CrdtError::from)?;
    let asset = prepare::asset_of(&mut tx, asset_id).await?;
    let Some((org_id, asset_kind)) = asset.filter(|(org, _)| *org == scope.org_id) else {
        return Err(VersionError::NotFound);
    };
    let head = prepare::head_of(&mut tx, org_id, asset_id).await?;
    let pending = match head {
        Some(head) => pending_of(store, &mut tx, asset_id, asset_kind, head).await?,
        None => None,
    };
    tx.commit().await.map_err(CrdtError::from)?;
    Ok((head, pending))
}

pub(super) async fn read(
    store: &CrdtStore,
    scope: &VersionScope,
) -> Result<LiveState, VersionError> {
    let (head, pending) = load(store, scope).await?;
    let current = head.and_then(|head| head.current_snapshot_id);
    let content = match (pending, current) {
        (Some(merge), _) => {
            Content::Merged(Box::new(merged(&mut start_merge(store, merge)).await?))
        }
        (None, Some(id)) => Content::Settled(id),
        (None, None) => Content::Blank(blank(store)?),
    };
    Ok(LiveState {
        generation: head.map_or(INITIAL_GENERATION, |head| head.generation),
        compacted_seq: head.map_or(0, |head| head.compacted_seq),
        current,
        headless: head.is_none(),
        content,
    })
}

/// The stored bytes of a document nobody wrote to.
fn blank(store: &CrdtStore) -> Result<Vec<u8>, CrdtError> {
    let doc = merge::replay(None, &[])?;
    let encoded = merge::encode(&doc, store.config.max_snapshot_bytes)?;
    merge::compress(&encoded, store.config.zstd_level)
}
