//! PostgreSQL [`achilles_blobs::ActiveEgressKeys`] implementation over `meeting_recordings`.

use std::collections::HashSet;

use achilles_blobs::{ActiveEgressKeys, BoxFuture};
use sqlx::PgConnection;

/// Reports `egress/` storage keys referenced by a `meeting_recordings` row. A `failed` row
/// keeps its key only for 24 hours after it ended, so its file can still be collected later.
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
            // Keep a failed row's key for 24 hours: within 23 hours of `ended_at` a late
            // egress_ended can move it back to processing (`to_processing` in achilles-meetings).
            let found: Vec<String> = sqlx::query_scalar(
                "SELECT storage_key FROM meeting_recordings \
                 WHERE storage_key = ANY($1) \
                   AND (status <> 'failed' OR ended_at > now() - interval '24 hours')",
            )
            .bind(keys)
            .fetch_all(&mut *conn)
            .await?;
            Ok(found.into_iter().collect())
        })
    }
}
