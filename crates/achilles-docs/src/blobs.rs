//! The blob check of a Docs update (W4-3 PR A, plan item 6): every referenced blob must be one of
//! the organization's, in any status. W4-3a pins pending blobs, so a status filter would refuse them.

use std::collections::BTreeSet;
use std::time::Duration;

use achilles_crdt::BlobCheckError;
use sqlx::PgPool;
use uuid::Uuid;

/// How long the check may take before the room closes the sender and reloads (plan item 6).
const TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) async fn check(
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
