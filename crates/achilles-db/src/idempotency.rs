//! Claiming client idempotency keys inside the caller's transaction, and pruning
//! expired ones. A claim row lives and dies with the transaction that creates the
//! resource, so a rolled-back create never burns its key.

use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

/// How long a claimed idempotency key replays: 24 hours.
pub const DEFAULT_IDEMPOTENCY_TTL_SECS: i64 = 86_400;
/// Scope of `POST /v1/calendar/events` creates.
pub const SCOPE_CALENDAR_EVENT_CREATE: &str = "calendar_event_create";
/// Scope of `POST /v1/teams` creates.
pub const SCOPE_TEAM_CREATE: &str = "team_create";
/// Scope of doc comment thread creates.
pub const SCOPE_DOC_COMMENT_THREAD_CREATE: &str = "doc_comment_thread_create";
/// Scope of doc comment reply creates.
pub const SCOPE_DOC_COMMENT_CREATE: &str = "doc_comment_create";
/// Scope of doc body mention notifications.
pub const SCOPE_DOC_MENTION_NOTIFY: &str = "doc_mention_notify";
/// Scope of Docs created from a chat.
pub const SCOPE_CHAT_DOC_CREATE: &str = "chat_doc_create";

/// The outcome of claiming one idempotency key for one resource.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdempotencyClaim {
    /// This transaction claimed the key and must create the resource.
    Claimed,
    /// The key already produced this resource with the same request hash.
    Replay(Uuid),
    /// The key was already used for a different request.
    HashMismatch,
}

/// Claims `(org_id, actor_id, scope, request_key)` for `resource_id` inside `tx`,
/// first dropping the row when it has expired. Retries the claim a few times
/// because a concurrent transaction or the sweeper can delete an expired row
/// between the insert conflict and the follow-up read.
#[allow(
    clippy::too_many_arguments,
    reason = "the claim names every key column plus hash, resource and TTL"
)]
pub async fn claim_idempotency_key(
    tx: &mut Transaction<'_, Postgres>,
    org_id: Uuid,
    actor_id: Uuid,
    scope: &str,
    request_key: &str,
    request_hash: &[u8; 32],
    resource_id: Uuid,
    ttl_secs: i64,
) -> Result<IdempotencyClaim, sqlx::Error> {
    for _ in 0..3 {
        sqlx::query(
            "DELETE FROM idempotency_keys \
             WHERE org_id = $1 AND actor_id = $2 AND scope = $3 AND request_key = $4 \
               AND expires_at <= now()",
        )
        .bind(org_id)
        .bind(actor_id)
        .bind(scope)
        .bind(request_key)
        .execute(&mut **tx)
        .await?;

        let claimed: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO idempotency_keys \
                 (id, org_id, actor_id, scope, request_key, request_hash, resource_id, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8::double precision)) \
             ON CONFLICT (org_id, actor_id, scope, request_key) DO NOTHING \
             RETURNING id",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(actor_id)
        .bind(scope)
        .bind(request_key)
        .bind(request_hash.as_slice())
        .bind(resource_id)
        .bind(ttl_secs as f64)
        .fetch_optional(&mut **tx)
        .await?;
        if claimed.is_some() {
            return Ok(IdempotencyClaim::Claimed);
        }

        let existing: Option<(Vec<u8>, Uuid)> = sqlx::query_as(
            "SELECT request_hash, resource_id FROM idempotency_keys \
             WHERE org_id = $1 AND actor_id = $2 AND scope = $3 AND request_key = $4",
        )
        .bind(org_id)
        .bind(actor_id)
        .bind(scope)
        .bind(request_key)
        .fetch_optional(&mut **tx)
        .await?;
        if let Some((stored_hash, existing_id)) = existing {
            return Ok(if stored_hash.as_slice() == request_hash.as_slice() {
                IdempotencyClaim::Replay(existing_id)
            } else {
                IdempotencyClaim::HashMismatch
            });
        }
    }
    Err(sqlx::Error::RowNotFound)
}

/// Deletes up to 1000 expired idempotency keys, oldest first, skipping rows a
/// live transaction holds. Returns how many rows were deleted.
pub async fn prune_expired_idempotency_keys(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let mut conn = pool.acquire().await?;
    prune_expired_idempotency_keys_on(&mut conn).await
}

/// The prune itself on one connection: `SKIP LOCKED` means the delete never waits
/// on a row lock, so the connection cannot block whoever acquires it next.
async fn prune_expired_idempotency_keys_on(conn: &mut PgConnection) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "DELETE FROM idempotency_keys \
         WHERE id IN ( \
             SELECT id FROM idempotency_keys \
             WHERE expires_at <= now() \
             ORDER BY expires_at ASC \
             LIMIT 1000 \
             FOR UPDATE SKIP LOCKED \
         )",
    )
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}
