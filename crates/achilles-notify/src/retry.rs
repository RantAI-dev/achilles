//! Ingest failure tracking and exponential backoff for `notification_ingest_failures`.

use sqlx::{PgConnection, Row};
use uuid::Uuid;

pub(crate) const MAX_INGEST_ATTEMPTS: i32 = 10;
const MAX_BACKOFF_SECS: i64 = 60;

pub(crate) struct DueFailure {
    pub id: Uuid,
    pub event_id: Uuid,
    pub attempts: i32,
}

/// Computes `min(2^attempts, 60)` seconds for retry scheduling.
#[must_use]
pub(crate) fn retry_backoff_secs(attempts: i32) -> i64 {
    let exp = u32::try_from(attempts.max(0)).unwrap_or(6).min(6);
    1_i64
        .checked_shl(exp)
        .unwrap_or(MAX_BACKOFF_SECS)
        .min(MAX_BACKOFF_SECS)
}

pub(crate) async fn fetch_due_failures(
    conn: &mut PgConnection,
    limit: i64,
) -> Result<Vec<DueFailure>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT id, event_id, attempts \
         FROM notification_ingest_failures \
         WHERE attempts < 10 AND next_attempt_at <= now() \
         ORDER BY next_attempt_at ASC, id ASC \
         LIMIT $1 \
         FOR UPDATE",
    )
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;

    rows.into_iter()
        .map(|row| {
            Ok(DueFailure {
                id: row.try_get("id")?,
                event_id: row.try_get("event_id")?,
                attempts: row.try_get("attempts")?,
            })
        })
        .collect()
}

pub(crate) async fn record_initial_failure(
    conn: &mut PgConnection,
    event_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO notification_ingest_failures (id, event_id, attempts, next_attempt_at) \
         VALUES ($1, $2, 1, now() + interval '2 seconds') \
         ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(event_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(crate) async fn record_retry_failure(
    conn: &mut PgConnection,
    failure_id: Uuid,
    current_attempts: i32,
) -> Result<i32, sqlx::Error> {
    let next_attempts = current_attempts.saturating_add(1).min(MAX_INGEST_ATTEMPTS);
    if next_attempts >= MAX_INGEST_ATTEMPTS {
        sqlx::query(
            "UPDATE notification_ingest_failures \
             SET attempts = 10, updated_at = now() \
             WHERE id = $1",
        )
        .bind(failure_id)
        .execute(&mut *conn)
        .await?;
    } else {
        // Attempts counted before the increment: after the first failed retry (attempts was 1)
        // the next try waits another 2 s, matching the initial failure's 2 s delay.
        let backoff_secs = retry_backoff_secs(current_attempts);
        sqlx::query(
            "UPDATE notification_ingest_failures \
             SET attempts = $2, \
                 next_attempt_at = now() + ($3 * interval '1 second'), \
                 updated_at = now() \
             WHERE id = $1",
        )
        .bind(failure_id)
        .bind(next_attempts)
        .bind(backoff_secs)
        .execute(&mut *conn)
        .await?;
    }
    Ok(next_attempts)
}

pub(crate) async fn delete_failure(
    conn: &mut PgConnection,
    failure_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM notification_ingest_failures WHERE id = $1")
        .bind(failure_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Deletes up to `limit` failures the consumer gave up on (`attempts = 10`) that have not changed
/// for 7 days, oldest first. The 7 days leave time to read the event after the error log line.
pub(crate) async fn prune_dead_failures(
    conn: &mut PgConnection,
    limit: i64,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "DELETE FROM notification_ingest_failures \
         WHERE id IN ( \
             SELECT id FROM notification_ingest_failures \
             WHERE attempts = 10 AND updated_at < now() - interval '7 days' \
             ORDER BY updated_at, id \
             LIMIT $1 \
         )",
    )
    .bind(limit)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// Whether the consumer is retrying this event after an earlier failed ingest. A source uses it to
/// skip work that state changed since the first attempt has already made stale.
pub async fn is_retry(conn: &mut PgConnection, event_id: Uuid) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM notification_ingest_failures WHERE event_id = $1)",
    )
    .bind(event_id)
    .fetch_one(&mut *conn)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_retry_waits_2_seconds_because_attempts_count_before_the_increment() {
        assert_eq!(retry_backoff_secs(1), 2);
        assert_eq!(retry_backoff_secs(2), 4);
        assert_eq!(retry_backoff_secs(3), 8);
        assert_eq!(retry_backoff_secs(4), 16);
        assert_eq!(retry_backoff_secs(5), 32);
        assert_eq!(retry_backoff_secs(6), 60);
        assert_eq!(retry_backoff_secs(9), 60);
    }
}
