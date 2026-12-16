//! PostgreSQL [`achilles_blobs::ActiveEgressKeys`] implementation over `meeting_recordings`.

use std::collections::HashSet;

use achilles_blobs::{ActiveEgressKeys, BoxFuture};
use achilles_meetings::recording_owned_keys;
use sqlx::PgConnection;

/// Reports `egress/` storage keys that a `meeting_recordings` row owns. The rule lives in
/// `achilles-meetings`, beside the orphan drain that applies it too: a `failed` row keeps its key
/// for 24 hours after it ended, so its file can still be collected later.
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
        Box::pin(recording_owned_keys(conn, keys))
    }
}
