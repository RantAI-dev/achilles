//! Reading the content of one kept version.

use uuid::Uuid;

use super::restore::{KEPT_SQL, begin_read};
use super::{VersionError, VersionGuard, VersionScope};
use crate::codec;
use crate::error::CrdtError;
use crate::extract::ExtractError;
use crate::snapshot::snapshot_meta;
use crate::store::CrdtStore;

pub(super) async fn content(
    store: &CrdtStore,
    scope: &VersionScope,
    version_id: Uuid,
    guard: &dyn VersionGuard,
) -> Result<Vec<u8>, VersionError> {
    let stored = load_packed(store, scope, version_id, guard).await?;
    // Up to `max_snapshot_bytes` of output: not while the connection is held, and not on a thread
    // that serves the sockets.
    let limit = store.config.max_snapshot_bytes;
    let bytes = tokio::task::spawn_blocking(move || codec::decompress(&stored, limit))
        .await
        .map_err(|err| {
            CrdtError::Extract(ExtractError(format!("the decompress task failed: {err}")))
        })??;
    Ok(bytes)
}

/// The stored, still packed bytes of the version, judged and read in one transaction.
async fn load_packed(
    store: &CrdtStore,
    scope: &VersionScope,
    version_id: Uuid,
    guard: &dyn VersionGuard,
) -> Result<Vec<u8>, VersionError> {
    let mut tx = begin_read(store).await?;
    guard.check(&mut tx).await?;
    let kept: Option<i32> = sqlx::query_scalar(KEPT_SQL)
        .bind(scope.org_id)
        .bind(scope.asset_id)
        .bind(version_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(CrdtError::from)?;
    if kept.is_none() {
        return Err(VersionError::NotFound);
    }
    let meta = snapshot_meta(&mut tx, scope.org_id, version_id).await?;
    let stored = store.snapshots.get(&mut tx, &meta).await?;
    tx.commit().await.map_err(CrdtError::from)?;
    Ok(stored)
}
