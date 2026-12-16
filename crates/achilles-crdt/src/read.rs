//! The read path (plan section 5, item 7): the state of one asset in one REPEATABLE READ, READ ONLY
//! transaction, so the head, the snapshot and the updates all come from one point in time.

use uuid::Uuid;

use crate::INITIAL_GENERATION;
use crate::codec;
use crate::error::CrdtError;
use crate::snapshot::snapshot_meta;
use crate::state::{DocState, StoredUpdate};
use crate::store::CrdtStore;

const READ_ONLY_SQL: &str = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY";

/// A trashed asset still loads, so this does not look at `trashed_at`.
const ASSET_EXISTS_SQL: &str =
    "SELECT EXISTS (SELECT 1 FROM workspace_assets WHERE org_id = $1 AND id = $2)";

const HEAD_SQL: &str = "SELECT generation, last_seq, compacted_seq, current_snapshot_id \
     FROM crdt_heads WHERE org_id = $1 AND asset_id = $2";

const UPDATES_SQL: &str = "SELECT seq, payload FROM crdt_updates \
     WHERE org_id = $1 AND asset_id = $2 AND generation = $3 AND seq > $4 ORDER BY seq";

impl CrdtStore {
    /// Reads the state of `asset_id` in one consistent snapshot: the current snapshot and every
    /// update after it.
    pub async fn load_state(&self, org_id: Uuid, asset_id: Uuid) -> Result<DocState, CrdtError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query(READ_ONLY_SQL).execute(&mut *tx).await?;

        let exists: bool = sqlx::query_scalar(ASSET_EXISTS_SQL)
            .bind(org_id)
            .bind(asset_id)
            .fetch_one(&mut *tx)
            .await?;
        if !exists {
            return Err(CrdtError::AssetNotFound);
        }

        let head: Option<(i64, i64, i64, Option<Uuid>)> = sqlx::query_as(HEAD_SQL)
            .bind(org_id)
            .bind(asset_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some((generation, last_seq, compacted_seq, current_snapshot_id)) = head else {
            tx.commit().await?;
            return Ok(DocState {
                generation: INITIAL_GENERATION,
                last_seq: 0,
                compacted_seq: 0,
                current_snapshot_id: None,
                snapshot: None,
                updates: Vec::new(),
            });
        };

        let snapshot = match current_snapshot_id {
            Some(snapshot_id) => {
                let meta = snapshot_meta(&mut tx, org_id, snapshot_id).await?;
                let stored = self.snapshots.get(&mut tx, &meta).await?;
                Some(codec::decompress(&stored, self.config.max_snapshot_bytes)?)
            }
            None => None,
        };

        let rows: Vec<(i64, Vec<u8>)> = sqlx::query_as(UPDATES_SQL)
            .bind(org_id)
            .bind(asset_id)
            .bind(generation)
            .bind(compacted_seq)
            .fetch_all(&mut *tx)
            .await?;
        tx.commit().await?;

        Ok(DocState {
            generation,
            last_seq,
            compacted_seq,
            current_snapshot_id,
            snapshot,
            updates: rows
                .into_iter()
                .map(|(seq, payload)| StoredUpdate { seq, payload })
                .collect(),
        })
    }
}
