//! The read phase of naming the live state (plan P3): one REPEATABLE READ transaction reads the head,
//! its snapshot and the pending updates, and the merge runs after it on a blocking thread.

use std::sync::Arc;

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

type Merge = (MergeInput, Arc<dyn CompactionExtractor>);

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
        Some(head) if head.last_seq > head.compacted_seq => {
            let extractor = store
                .extractors
                .get(&asset_kind)
                .cloned()
                .ok_or(CrdtError::NoExtractor(asset_kind))?;
            let updates = prepare::pending_updates(&mut tx, &head, asset_id).await?;
            let base = match head.current_snapshot_id {
                Some(id) => Some(prepare::load_snapshot(&mut tx, store, org_id, id).await?),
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
            Some((input, extractor))
        }
        _ => None,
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
        (Some((input, extractor)), _) => {
            let config = store.config.clone();
            let plan = tokio::task::spawn_blocking(move || {
                prepare::build_merge(&input, extractor.as_ref(), &config)
            })
            .await
            .map_err(|err| {
                CrdtError::Extract(ExtractError(format!("the merge task failed: {err}")))
            })??;
            Content::Merged(Box::new(plan))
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
