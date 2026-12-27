//! The transactions that end an upload in parts, shared by abort, a failed start and the expiry
//! pass. One that locks an upload row takes its locks in this order: organization (`KEY SHARE`),
//! upload row, org storage, reservation, blob, orphan queue.

use sqlx::{PgConnection, PgPool};

use super::multipart_upload::MultipartState;
use super::*;
use crate::orphan_keys::enqueue_orphan_key;
use crate::reclaim::{blob_tuples, delete_row_unless_referenced};

/// A part URL lives 15 minutes, and SeaweedFS takes a part after an abort, so the drain aborts
/// once more after that.
const ABORT_DRAIN_DELAY: Duration = Duration::from_secs(16 * 60);

/// Holds off a delete of the organization, which would cascade to the rows locked next. False
/// when the organization is gone.
pub(super) async fn lock_organization(
    conn: &mut PgConnection,
    org_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let found: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM organizations WHERE id = $1 FOR KEY SHARE")
            .bind(org_id)
            .fetch_optional(conn)
            .await?;
    Ok(found.is_some())
}

/// Who ends an upload.
pub(super) struct Ender<'a> {
    pub(super) actor: Actor,
    pub(super) request_id: Option<RequestId>,
    /// Set by the expiry pass: only an upload expired by this time ends, and a locked one is
    /// left to whoever holds it.
    pub(super) expired_before: Option<&'a str>,
}

pub(super) enum Ended {
    /// This call ended it. The S3 upload is still to be aborted.
    Now {
        storage_key: String,
        upload_id: String,
    },
    /// It was not `open`; nothing changed.
    Already(MultipartState),
    /// No row, or the expiry pass may not take it.
    Untouched,
}

/// An upload that ends without becoming a file: `aborted` or `failed`.
pub(super) struct Ending<'a> {
    pub(super) org_id: Uuid,
    pub(super) blob_id: Uuid,
    pub(super) state: MultipartState,
    pub(super) storage_key: &'a str,
    pub(super) upload_id: &'a str,
    /// How long the drain waits before its first try.
    pub(super) delay: Duration,
}

/// Fails the blob, releases its reservation, moves the upload to its end state and queues the key.
/// The caller holds the organization and the upload row, and writes the audit row.
pub(super) async fn take_back(
    conn: &mut PgConnection,
    guard: &dyn BlobQuotaGuard,
    ending: Ending<'_>,
) -> Result<(), BlobError> {
    let (org_id, blob_id) = (ending.org_id, ending.blob_id);
    guard.lock_org_storage(conn, org_id).await?;
    guard.release(conn, org_id, blob_id).await?;
    sqlx::query(
        "UPDATE blobs SET status = 'failed', updated_at = now() WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE blob_multipart_uploads \
         SET state = $3, next_verify_at = NULL, verify_lease_until = NULL, updated_at = now() \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .bind(ending.state.as_str())
    .execute(&mut *conn)
    .await?;
    enqueue_orphan_key(
        conn,
        ending.storage_key,
        Some(ending.upload_id),
        ending.delay,
    )
    .await
}

/// Moves an `open` upload to `aborted` in one transaction: the blob fails, the reservation is
/// released and the key is queued.
pub(super) async fn end_open_upload(
    pool: &PgPool,
    guard: &dyn BlobQuotaGuard,
    org_id: Uuid,
    blob_id: Uuid,
    by: Ender<'_>,
) -> Result<Ended, BlobError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    if !lock_organization(&mut tx, org_id).await? {
        return Ok(Ended::Untouched);
    }
    let lock = if by.expired_before.is_some() {
        "SELECT state, storage_key, upload_id FROM blob_multipart_uploads \
         WHERE org_id = $1 AND blob_id = $2 AND expires_at <= $3::timestamptz \
         FOR UPDATE SKIP LOCKED"
    } else {
        "SELECT state, storage_key, upload_id FROM blob_multipart_uploads \
         WHERE org_id = $1 AND blob_id = $2 AND $3::timestamptz IS NULL \
         FOR UPDATE"
    };
    let row: Option<(String, String, String)> = sqlx::query_as(lock)
        .bind(org_id)
        .bind(blob_id)
        .bind(by.expired_before)
        .fetch_optional(&mut *tx)
        .await?;
    let Some((state, storage_key, upload_id)) = row else {
        return Ok(Ended::Untouched);
    };
    let state = MultipartState::parse(&state)?;
    if state != MultipartState::Open {
        return Ok(Ended::Already(state));
    }

    let ending = Ending {
        org_id,
        blob_id,
        state: MultipartState::Aborted,
        storage_key: &storage_key,
        upload_id: &upload_id,
        delay: ABORT_DRAIN_DELAY,
    };
    take_back(&mut tx, guard, ending).await?;
    let metadata = match by.expired_before {
        Some(_) => json!({ "reason": "upload_expired" }),
        None => json!({}),
    };
    achilles_audit::record(
        &mut tx,
        &AuditEvent {
            org_id: Some(org_id),
            actor: by.actor,
            request_id: by.request_id,
            action: "blob.multipart_aborted".to_owned(),
            object_type: Some("blob".to_owned()),
            object_id: Some(blob_id),
            outcome: Outcome::Succeeded,
            metadata,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Ended::Now {
        storage_key,
        upload_id,
    })
}

/// Drops the S3 upload at once, best effort: the queued key makes the drain do it again.
pub(super) async fn abort_in_store(
    store: &dyn ObjectStore,
    limit: Duration,
    key: &str,
    upload_id: &str,
) {
    match tokio::time::timeout(limit, store.abort_multipart(key, upload_id)).await {
        Ok(Ok(()) | Err(StoreError::NoSuchUpload)) => {}
        Ok(Err(err)) => {
            tracing::warn!(key, error = %err, "best-effort multipart abort failed");
        }
        Err(_elapsed) => {
            tracing::warn!(key, "best-effort multipart abort timed out");
        }
    }
}

pub(super) enum Removed {
    Done,
    /// Locked, gone or no longer what the caller saw.
    Left,
    Referenced,
}

/// Which pending blob without an upload row to remove, and why.
pub(super) struct Rowless<'a> {
    pub(super) actor: Actor,
    pub(super) request_id: Option<RequestId>,
    pub(super) reason: &'static str,
    /// Key and upload id of an S3 upload to queue along with the removal.
    pub(super) queue: Option<(&'a str, &'a str)>,
    /// Set by the expiry pass: only a blob this old goes, and a locked one is left.
    pub(super) created_before: Option<&'a str>,
}

/// Removes a pending multipart blob that has no upload row, with its reservation and tuples.
pub(super) async fn remove_rowless_upload(
    pool: &PgPool,
    guard: &dyn BlobQuotaGuard,
    org_id: Uuid,
    blob_id: Uuid,
    how: Rowless<'_>,
) -> Result<Removed, BlobError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let mut removed = Removed::Left;
    if lock_organization(&mut tx, org_id).await? {
        guard.lock_org_storage(&mut tx, org_id).await?;
        guard.release(&mut tx, org_id, blob_id).await?;
        let lock = if how.created_before.is_some() {
            "SELECT id FROM blobs WHERE org_id = $1 AND id = $2 \
               AND status = 'pending' AND upload_kind = 'multipart' \
               AND created_at <= $3::timestamptz \
             FOR UPDATE SKIP LOCKED"
        } else {
            "SELECT id FROM blobs WHERE org_id = $1 AND id = $2 \
               AND status = 'pending' AND upload_kind = 'multipart' \
               AND $3::timestamptz IS NULL \
             FOR UPDATE"
        };
        let locked: Option<Uuid> = sqlx::query_scalar(lock)
            .bind(org_id)
            .bind(blob_id)
            .bind(how.created_before)
            .fetch_optional(&mut *tx)
            .await?;
        if locked.is_some() {
            // A statement of its own: it sees a row committed while the lock was awaited.
            let has_row: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM blob_multipart_uploads \
                 WHERE org_id = $1 AND blob_id = $2)",
            )
            .bind(org_id)
            .bind(blob_id)
            .fetch_one(&mut *tx)
            .await?;
            if has_row {
                return Ok(Removed::Left);
            }
            let by = (how.actor, how.request_id);
            if !delete_blob(&mut tx, guard, org_id, blob_id, by, how.reason).await? {
                return Ok(Removed::Referenced);
            }
            removed = Removed::Done;
        } else if how.created_before.is_some() {
            return Ok(Removed::Left);
        }
    }
    if let Some((key, upload_id)) = how.queue {
        enqueue_orphan_key(&mut tx, key, Some(upload_id), ABORT_DRAIN_DELAY).await?;
    }
    tx.commit().await?;
    Ok(removed)
}

/// Removes a `failed` or `aborted` upload that ended before `ended_before`: the upload row first,
/// then the blob with its tuples. Its key was queued when it ended.
pub(super) async fn remove_ended_upload(
    pool: &PgPool,
    guard: &dyn BlobQuotaGuard,
    org_id: Uuid,
    blob_id: Uuid,
    ended_before: &str,
) -> Result<Removed, BlobError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    if !lock_organization(&mut tx, org_id).await? {
        return Ok(Removed::Left);
    }
    let locked: Option<Uuid> = sqlx::query_scalar(
        "SELECT blob_id FROM blob_multipart_uploads \
         WHERE org_id = $1 AND blob_id = $2 AND state IN ('failed', 'aborted') \
           AND updated_at <= $3::timestamptz \
         FOR UPDATE SKIP LOCKED",
    )
    .bind(org_id)
    .bind(blob_id)
    .bind(ended_before)
    .fetch_optional(&mut *tx)
    .await?;
    if locked.is_none() {
        return Ok(Removed::Left);
    }
    guard.release(&mut tx, org_id, blob_id).await?;
    sqlx::query("DELETE FROM blob_multipart_uploads WHERE org_id = $1 AND blob_id = $2")
        .bind(org_id)
        .bind(blob_id)
        .execute(&mut *tx)
        .await?;
    let by = (Actor::system(), None);
    if !delete_blob(&mut tx, guard, org_id, blob_id, by, "upload_ended").await? {
        return Ok(Removed::Referenced);
    }
    tx.commit().await?;
    Ok(Removed::Done)
}

/// Deletes the blob row and its tuples and records `blob.deleted`. False when something still
/// references it; the caller then rolls back.
async fn delete_blob(
    conn: &mut PgConnection,
    guard: &dyn BlobQuotaGuard,
    org_id: Uuid,
    blob_id: Uuid,
    (actor, request_id): (Actor, Option<RequestId>),
    reason: &'static str,
) -> Result<bool, BlobError> {
    let tuples = blob_tuples(conn, org_id, blob_id).await?;
    guard.drop_registrations(conn, org_id, blob_id).await?;
    if !delete_row_unless_referenced(conn, org_id, blob_id).await? {
        return Ok(false);
    }
    if !tuples.is_empty() {
        let ctx = AuditContext {
            actor,
            request_id: request_id.clone(),
        };
        PgTupleWriter::delete(conn, OrgId::new(org_id)?, &ctx, &tuples).await?;
    }
    achilles_audit::record(
        conn,
        &AuditEvent {
            org_id: Some(org_id),
            actor,
            request_id,
            action: "blob.deleted".to_owned(),
            object_type: Some("blob".to_owned()),
            object_id: Some(blob_id),
            outcome: Outcome::Succeeded,
            metadata: json!({ "reason": reason }),
        },
    )
    .await?;
    Ok(true)
}

impl BlobService {
    /// Ends an open upload of `caller`: the space is back at once. Aborting an aborted upload is
    /// the same success; any other state is `Conflict`.
    pub async fn abort_multipart(&self, caller: &Caller, id: Uuid) -> Result<(), BlobError> {
        let actor = caller.actor()?;
        self.owned_upload(caller, id).await?;
        let by = Ender {
            actor,
            request_id: caller.request_id.clone(),
            expired_before: None,
        };
        let guard = self.quota_guard.as_ref();
        match end_open_upload(&self.pool, guard, caller.org_id, id, by).await? {
            Ended::Now {
                storage_key,
                upload_id,
            } => {
                let limit = self.config.timeout.min(BEST_EFFORT_DELETE_CAP);
                abort_in_store(self.store.as_ref(), limit, &storage_key, &upload_id).await;
                Ok(())
            }
            Ended::Already(MultipartState::Aborted) => Ok(()),
            Ended::Already(_) => Err(BlobError::Conflict),
            Ended::Untouched => Err(BlobError::NotFound),
        }
    }
}
