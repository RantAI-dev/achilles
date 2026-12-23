//! The organization lock that a write takes before any asset or head row. An organization delete
//! locks the organization row, then the asset and head rows through its cascade. A write that locked
//! an asset or head row first would wait for that delete while the delete waited for the write
//! (40P01). Taking the organization first keeps one order for both.
//!
//! Writes that take it: the first append of an asset, every compaction commit (through
//! `lock_asset`), the purge, the duplicate (`duplicate.rs`), and every deleting transaction of the
//! version thinning (`versions/thin/delete.rs`). An append to an asset that already
//! has a head does not. It locks the head row only, and `crdt_updates` has no foreign key to
//! organizations. A new write that locks an asset or head row, or inserts a row with a foreign key to
//! the organization, takes this lock first.
//!
//! Every writer that deletes or replaces a snapshot, or deletes the updates of an asset, locks the
//! head `FOR UPDATE`. The duplicate's `FOR KEY SHARE` on the head relies on it.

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
