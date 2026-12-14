//! PostgreSQL [`achilles_blobs::ActiveEgressKeys`] implementation over `meeting_recordings`.

use std::collections::HashSet;

use achilles_blobs::{ActiveEgressKeys, BoxFuture};
use sqlx::PgConnection;

/// Reports `egress/` storage keys referenced by a `meeting_recordings` row in any state.
#[derive(Clone, Copy, Debug, Default)]
pub struct PgActiveEgressKeys;

impl PgActiveEgressKeys {
    /// Creates a [`PgActiveEgressKeys`] reader.
    #[must_use]
    pub fn new() -> Self {
        Self
    }
}

impl ActiveEgressKeys for PgActiveEgressKeys {
    fn active_keys<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        keys: &'a [String],
    ) -> BoxFuture<'a, Result<HashSet<String>, sqlx::Error>> {
        Box::pin(async move {
            if keys.is_empty() {
                return Ok(HashSet::new());
            }
            let found: Vec<String> = sqlx::query_scalar(
                "SELECT storage_key FROM meeting_recordings WHERE storage_key = ANY($1)",
            )
            .bind(keys)
            .fetch_all(&mut *conn)
            .await?;
            Ok(found.into_iter().collect())
        })
    }
}
