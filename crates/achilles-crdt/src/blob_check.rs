//! The blob check of a live update: every referenced blob must be one of the organization's, in
//! any status. Pending blobs are pinned too, so a status filter would refuse them.

use std::collections::BTreeSet;
use std::time::Duration;

use sqlx::PgPool;
use uuid::Uuid;

use crate::handler::BlobCheckError;

/// How long the check may take before the room closes the sender and reloads.
const TIMEOUT: Duration = Duration::from_secs(2);

/// A missing id is `NotInOrg`. A database error, or a 2 s timeout, is `Unavailable`.
pub async fn check_org_blobs(
    pool: &PgPool,
    org_id: Uuid,
    ids: &BTreeSet<Uuid>,
) -> Result<(), BlobCheckError> {
    if ids.is_empty() {
        return Ok(());
    }
    let wanted: Vec<Uuid> = ids.iter().copied().collect();
    let query = sqlx::query_scalar::<sqlx::Postgres, Uuid>(
        "SELECT id FROM blobs WHERE org_id = $1 AND id = ANY($2)",
    )
    .bind(org_id)
    .bind(wanted)
    .fetch_all(pool);
    all_found(ids, query).await
}

/// Like [`check_org_blobs`], for blobs that must be registered on the asset `asset_id` itself
/// (`workspace_asset_images`), whose foreign key keeps them in the organization.
pub async fn check_asset_images(
    pool: &PgPool,
    org_id: Uuid,
    asset_id: Uuid,
    ids: &BTreeSet<Uuid>,
) -> Result<(), BlobCheckError> {
    if ids.is_empty() {
        return Ok(());
    }
    let wanted: Vec<Uuid> = ids.iter().copied().collect();
    let query = sqlx::query_scalar::<sqlx::Postgres, Uuid>(
        "SELECT blob_id FROM workspace_asset_images \
         WHERE org_id = $1 AND asset_id = $2 AND blob_id = ANY($3)",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(wanted)
    .fetch_all(pool);
    all_found(ids, query).await
}

/// `query` returns those of `ids` that it finds.
async fn all_found(
    ids: &BTreeSet<Uuid>,
    query: impl Future<Output = Result<Vec<Uuid>, sqlx::Error>>,
) -> Result<(), BlobCheckError> {
    let rows = tokio::time::timeout(TIMEOUT, query)
        .await
        .map_err(|_| BlobCheckError::Unavailable)?
        .map_err(|_| BlobCheckError::Unavailable)?;
    let found: BTreeSet<Uuid> = rows.into_iter().collect();
    // The query returns only wanted ids, so equal counts mean every wanted id was found.
    if found.len() == ids.len() {
        Ok(())
    } else {
        Err(BlobCheckError::NotInOrg)
    }
}
