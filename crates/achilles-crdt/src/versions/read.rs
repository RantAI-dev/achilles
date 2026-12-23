//! Reading the content of one kept version.

use uuid::Uuid;

use super::{VersionError, VersionGuard, VersionScope};
use crate::compact::prepare::{self, READ_ONLY_SQL};
use crate::error::CrdtError;
use crate::store::CrdtStore;

const KEPT_SQL: &str = "SELECT EXISTS (SELECT 1 FROM crdt_snapshots \
     WHERE org_id = $1 AND asset_id = $2 AND id = $3 AND kind <> 'working')";

pub(super) async fn content(
    store: &CrdtStore,
    scope: &VersionScope,
    version_id: Uuid,
    guard: &dyn VersionGuard,
) -> Result<Vec<u8>, VersionError> {
    let mut tx = achilles_db::begin_request(&store.pool)
        .await
        .map_err(CrdtError::from)?;
    sqlx::query(READ_ONLY_SQL)
        .execute(&mut *tx)
        .await
        .map_err(CrdtError::from)?;
    guard.check(&mut tx).await?;
    let kept: bool = sqlx::query_scalar(KEPT_SQL)
        .bind(scope.org_id)
        .bind(scope.asset_id)
        .bind(version_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(CrdtError::from)?;
    if !kept {
        return Err(VersionError::NotFound);
    }
    let bytes = prepare::load_snapshot(&mut tx, store, scope.org_id, version_id).await?;
    tx.commit().await.map_err(CrdtError::from)?;
    Ok(bytes)
}
