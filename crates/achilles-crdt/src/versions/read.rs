//! Reading the content of one kept version.

use uuid::Uuid;

use super::restore::{KEPT_SQL, begin_read};
use super::{VersionError, VersionGuard, VersionScope};
use crate::compact::prepare;
use crate::error::CrdtError;
use crate::store::CrdtStore;

pub(super) async fn content(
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
    let bytes = prepare::load_snapshot(&mut tx, store, scope.org_id, version_id).await?;
    tx.commit().await.map_err(CrdtError::from)?;
    Ok(bytes)
}
