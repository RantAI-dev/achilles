//! Helpers for PostgreSQL tests in other crates, behind the `test-support` feature.

use sqlx::PgPool;
use uuid::Uuid;

use crate::error::CrdtError;

/// The restore-to-self of the tests (plan section 6): under the head's row lock, bumps the
/// generation and resets `last_seq`, `compacted_seq` and `pending_since`. Returns the new
/// generation, or `None` when the head is missing or holds updates past its compacted seq. A
/// caller that gets `None` checkpoints the asset and calls again.
pub async fn bump_generation_for_test(
    pool: &PgPool,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Option<i64>, CrdtError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let head: Option<(i64, i64)> = sqlx::query_as(
        "SELECT last_seq, compacted_seq FROM crdt_heads \
         WHERE org_id = $1 AND asset_id = $2 FOR UPDATE",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((last_seq, compacted_seq)) = head else {
        return Ok(None);
    };
    if last_seq != compacted_seq {
        return Ok(None);
    }
    let generation: i64 = sqlx::query_scalar(
        "UPDATE crdt_heads SET generation = generation + 1, last_seq = 0, compacted_seq = 0, \
         pending_since = NULL, updated_at = now() \
         WHERE org_id = $1 AND asset_id = $2 RETURNING generation",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(generation))
}
