//! Which `meeting_recordings` row owns a storage key. The orphan drain and `egress_gc` read this one
//! rule, so neither deletes a file that the other still counts as owned.

use std::collections::HashSet;

use sqlx::{AssertSqlSafe, PgConnection, Row};

/// SQL condition over the `status` and `ended_at` of a `meeting_recordings` row. It is true while
/// the row owns its storage key: in every state, except a `failed` row that ended more than 24
/// hours ago. Interpolated into queries, so the unqualified columns name the row being tested.
pub(crate) const OWNS_STORAGE_KEY: &str =
    "(status <> 'failed' OR ended_at > now() - interval '24 hours')";

/// Returns the subset of `keys` that a `meeting_recordings` row owns, read on `conn`.
///
/// `PgActiveEgressKeys` in `achilles-server` calls this for `egress_gc`, so the rule has one home.
pub async fn recording_owned_keys(
    conn: &mut PgConnection,
    keys: &[String],
) -> Result<HashSet<String>, sqlx::Error> {
    if keys.is_empty() {
        return Ok(HashSet::new());
    }
    let sql = format!(
        "SELECT storage_key FROM meeting_recordings \
         WHERE storage_key = ANY($1) AND {OWNS_STORAGE_KEY}"
    );
    let found: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql))
        .bind(keys)
        .fetch_all(conn)
        .await?;
    Ok(found.into_iter().collect())
}

/// What still claims the storage key of an orphan entry, decided by the drain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyClaim {
    /// No blob and no recording owns the key, so its file is an orphan and the drain deletes it.
    Free,
    /// A blob, or a recording row in a state that uses the file, owns the key. The drain drops
    /// the entry and keeps the file.
    InUse,
    /// Only a `failed` row younger than 24 hours owns the key. The drain keeps both the entry and
    /// the file, and the batch skips the entry until the row ages out.
    YoungFailed,
}

/// Reads the claim on `storage_key` in the caller's transaction.
///
/// A `Free` claim stays free until the drain deletes the file, so the delete can run after the
/// commit, outside any transaction. The only way to own a key again is a revived row or a new blob:
/// a `failed` row's `ended_at` is set once and never moves, and `to_processing` revives a failed row
/// only within 23 hours of it, so a row that failed more than 24 hours ago never owns its key again.
/// A row that is absent, or that already failed, cannot be claimed by a new row, because each
/// recording gets a new id and so a new key. Only the recording hash worker writes a blob under an
/// `egress/` key, and only for a row it has claimed in `processing`.
pub(crate) async fn key_claim(
    conn: &mut PgConnection,
    storage_key: &str,
) -> Result<KeyClaim, sqlx::Error> {
    let sql = format!(
        "SELECT \
             EXISTS (SELECT 1 FROM blobs WHERE storage_key = $1) AS blob_owned, \
             (SELECT status FROM meeting_recordings \
              WHERE storage_key = $1 AND {OWNS_STORAGE_KEY}) AS owner_status"
    );
    let row = sqlx::query(AssertSqlSafe(sql))
        .bind(storage_key)
        .fetch_one(conn)
        .await?;
    let blob_owned: bool = row.try_get("blob_owned")?;
    let owner_status: Option<String> = row.try_get("owner_status")?;
    Ok(match (blob_owned, owner_status.as_deref()) {
        (true, _) => KeyClaim::InUse,
        (false, Some("failed")) => KeyClaim::YoungFailed,
        (false, Some(_)) => KeyClaim::InUse,
        (false, None) => KeyClaim::Free,
    })
}
