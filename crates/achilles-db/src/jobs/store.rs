//! Persistence helpers for `scheduled_jobs`: scheduling with deduplication, cancellation and
//! pruning.

use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

const PRUNE_BATCH_LIMIT: i64 = 100;

/// One job to schedule in the caller's transaction.
#[derive(Clone, Debug, PartialEq)]
pub struct NewScheduledJob {
    pub id: Uuid,
    pub org_id: Uuid,
    pub kind: String,
    pub run_at_ms: i64,
    pub payload: Value,
    pub dedupe_key: Option<String>,
}

/// Inserts a pending job, or updates the existing pending row matching `(org_id, kind,
/// dedupe_key)` when `dedupe_key` is `Some`. Returns the resulting row's id.
pub async fn schedule_job(
    conn: &mut PgConnection,
    job: &NewScheduledJob,
) -> Result<Uuid, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO scheduled_jobs (id, org_id, kind, dedupe_key, payload, run_at) \
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6::float8 / 1000.0)) \
         ON CONFLICT (org_id, kind, dedupe_key) \
         WHERE status = 'pending' AND dedupe_key IS NOT NULL \
         DO UPDATE SET \
             run_at = EXCLUDED.run_at, \
             payload = EXCLUDED.payload, \
             attempts = 0, \
             last_error = NULL, \
             updated_at = now() \
         RETURNING id",
    )
    .bind(job.id)
    .bind(job.org_id)
    .bind(&job.kind)
    .bind(&job.dedupe_key)
    .bind(&job.payload)
    .bind(job.run_at_ms)
    .fetch_one(&mut *conn)
    .await
}

/// Cancels the pending job matching `(org_id, kind, dedupe_key)`, returning `true` when a row
/// changed. Skips any row currently locked by a runner so callers holding domain locks never block.
pub async fn cancel_job(
    conn: &mut PgConnection,
    org_id: Uuid,
    kind: &str,
    dedupe_key: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE scheduled_jobs \
         SET status = 'cancelled', updated_at = now() \
         WHERE id = ( \
             SELECT id FROM scheduled_jobs \
             WHERE org_id = $1 AND kind = $2 AND dedupe_key = $3 AND status = 'pending' \
             LIMIT 1 \
             FOR UPDATE SKIP LOCKED \
         )",
    )
    .bind(org_id)
    .bind(kind)
    .bind(dedupe_key)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Deletes up to 100 `completed` or `cancelled` jobs whose `updated_at` is older than 7 days,
/// oldest first, returning how many rows were deleted.
pub async fn prune_finished_jobs(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "DELETE FROM scheduled_jobs \
         WHERE id IN ( \
             SELECT id FROM scheduled_jobs \
             WHERE status IN ('completed', 'cancelled') \
               AND updated_at < now() - interval '7 days' \
             ORDER BY updated_at ASC \
             LIMIT $1 \
             FOR UPDATE SKIP LOCKED \
         )",
    )
    .bind(PRUNE_BATCH_LIMIT)
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}
