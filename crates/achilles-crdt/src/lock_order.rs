//! The organization lock that a write takes before any asset or head row. An organization delete
//! locks the organization row, then the asset and head rows through its cascade. A write that locked
//! an asset or head row first would wait for that delete while the delete waited for the write
//! (40P01). Taking the organization first keeps one order for both.
//!
//! Writes that take it: the purge and the duplicate (`duplicate.rs`). A new write that locks
//! an asset or head row takes this lock first.

use sqlx::PgConnection;
use uuid::Uuid;

const LOCK_ORGANIZATION_SQL: &str = "SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE";

/// Locks the organization row `FOR KEY SHARE`. `false` when the organization is already gone.
pub(crate) async fn lock_organization(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let locked: Option<Uuid> = sqlx::query_scalar(LOCK_ORGANIZATION_SQL)
        .bind(org_id)
        .fetch_optional(conn)
        .await?;
    Ok(locked.is_some())
}
