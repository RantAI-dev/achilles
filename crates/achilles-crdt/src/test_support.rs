//! Helpers for PostgreSQL tests in other crates, behind the `test-support` feature. The body lands
//! in slice A.
#![expect(clippy::todo, unused_variables, reason = "bodies land in slice A")]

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
    todo!()
}
