//! The outbox dispatcher: claims one committed pending row per transaction, delivers it by its
//! `delivery_mode`, and retries a failed delivery with backoff.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::time::system_time_from_epoch_ms;
use sqlx::{PgPool, Postgres, Row, Transaction};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::router::{ClaimedOutboxRow, Delivery, OutboxRouter};
use super::{DeliveryMode, Fanout, OutboxError, RealtimeEvent};

const DISPATCH_BATCH_LIMIT: usize = 100;
const DISPATCH_POLL_INTERVAL: Duration = Duration::from_secs(1);
const MAX_OUTBOX_ATTEMPTS: i32 = 10;
const MAX_BACKOFF_SECS: i64 = 60;

/// Runs the background outbox dispatcher until `shutdown` becomes `true`.
///
/// Wakes on `wake` or every 1 second, draining batches of up to 100 rows per wake while pending
/// rows remain. Each claimed row, whatever its mode, also wakes `claimed`, which the notification
/// consumer waits on: a row the dispatcher can claim is committed, so the consumer can read it too.
pub async fn run_dispatcher(
    pool: PgPool,
    router: Arc<OutboxRouter>,
    wake: Arc<Notify>,
    claimed: Arc<Notify>,
    fanout: Arc<dyn Fanout>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        if *shutdown.borrow() {
            break;
        }

        let mut drained_full_batch = false;
        for _ in 0..DISPATCH_BATCH_LIMIT {
            if *shutdown.borrow() {
                return;
            }
            match process_one_outbox_row(&pool, &router, fanout.as_ref()).await {
                Ok(true) => {
                    claimed.notify_one();
                    drained_full_batch = true;
                }
                Ok(false) => {
                    drained_full_batch = false;
                    break;
                }
                Err(err) => {
                    tracing::warn!(error = %err, "outbox dispatcher batch error");
                    drained_full_batch = false;
                    break;
                }
            }
        }

        if drained_full_batch {
            continue;
        }

        tokio::select! {
            () = wake.notified() => {}
            () = tokio::time::sleep(DISPATCH_POLL_INTERVAL) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
        }
    }
}

/// Claims and processes a single due pending row in its own transaction.
///
/// Returns `Ok(true)` if a row was claimed (delivered, scheduled for retry, or failed closed), or
/// `Ok(false)` when no pending row is currently due.
pub async fn process_one_outbox_row(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
) -> Result<bool, OutboxError> {
    let mut tx = pool.begin().await?;
    let Some(row) = claim(&mut tx).await? else {
        return Ok(false);
    };

    match deliver(&mut tx, &row, router, fanout).await {
        Ok(()) => {
            tx.commit().await?;
        }
        Err(OutboxError::UnknownAggregate(aggregate_type)) => {
            // Fail closed: nobody receives a row no handler can route, and a retry cannot help
            // because handlers are registered once at boot. Marked in the claiming transaction, so
            // no other dispatcher sees the row pending in between.
            tracing::error!(
                outbox_id = %row.id,
                event_type = %row.event_type,
                aggregate_type = %aggregate_type,
                "outbox event has no handler for its aggregate type; failed closed"
            );
            sqlx::query(
                "UPDATE outbox_events \
                 SET attempts = attempts + 1, status = 'failed', updated_at = now() \
                 WHERE id = $1",
            )
            .bind(row.id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
        Err(err) => {
            // Roll back the row's transaction so its lock releases cleanly, then record the retry
            // in an independent statement without affecting any other row.
            drop(tx);
            record_outbox_retry(pool, &row, &err).await?;
        }
    }

    Ok(true)
}

async fn claim(
    tx: &mut Transaction<'_, Postgres>,
) -> Result<Option<ClaimedOutboxRow>, OutboxError> {
    let maybe_row = sqlx::query(
        "SELECT id, org_id, event_type, aggregate_type, aggregate_id, delivery_mode, \
                target_org_id, target_user_id, payload, attempts, thread_seq, quoted_thread_seq, \
                trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms \
         FROM outbox_events \
         WHERE status = 'pending' AND available_at <= now() \
         ORDER BY id ASC \
         LIMIT 1 \
         FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut **tx)
    .await?;

    let Some(row) = maybe_row else {
        return Ok(None);
    };
    let mode: String = row.try_get("delivery_mode")?;
    let target_org_id: Option<Uuid> = row.try_get("target_org_id")?;
    let target_user_id: Option<Uuid> = row.try_get("target_user_id")?;
    Ok(Some(ClaimedOutboxRow {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        event_type: row.try_get("event_type")?,
        aggregate_type: row.try_get("aggregate_type")?,
        aggregate_id: row.try_get("aggregate_id")?,
        // The column's CHECK allows only the three modes.
        delivery_mode: DeliveryMode::parse(&mode)
            .ok_or(OutboxError::InvalidEvent("unknown delivery_mode"))?,
        target: target_org_id.zip(target_user_id),
        payload: row.try_get("payload")?,
        attempts: row.try_get("attempts")?,
        created_at_ms: row.try_get("created_at_ms")?,
        thread_seq: row.try_get("thread_seq")?,
        quoted_thread_seq: row.try_get("quoted_thread_seq")?,
    }))
}

/// Resolves the row's deliveries, calls `Fanout` for each while the row is still `pending`, then
/// marks the row `published`. The caller commits afterwards: a failure or a crash between Fanout
/// and the commit leaves the row `pending`, so the event is re-sent (at least once), never lost.
async fn deliver(
    tx: &mut Transaction<'_, Postgres>,
    row: &ClaimedOutboxRow,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
) -> Result<(), OutboxError> {
    let deliveries = match row.delivery_mode {
        DeliveryMode::Aggregate => {
            let handler = router
                .handler(&row.aggregate_type)
                .ok_or_else(|| OutboxError::UnknownAggregate(row.aggregate_type.clone()))?;
            handler.deliveries(tx, row).await?
        }
        DeliveryMode::Targeted => {
            let (org_id, user_id) = row
                .target
                .ok_or(OutboxError::InvalidEvent("a targeted event needs a target"))?;
            vec![Delivery {
                org_id,
                user_id,
                data: row.payload.clone(),
            }]
        }
        DeliveryMode::ConsumerOnly => Vec::new(),
    };

    let occurred_at = system_time_from_epoch_ms(row.created_at_ms);
    for delivery in deliveries {
        fanout.publish_to_user(
            delivery.org_id,
            delivery.user_id,
            RealtimeEvent {
                id: row.id,
                event_type: row.event_type.clone(),
                occurred_at,
                tenant_id: delivery.org_id,
                data: delivery.data,
            },
        );
    }

    sqlx::query(
        "UPDATE outbox_events \
         SET status = 'published', published_at = now(), updated_at = now() \
         WHERE id = $1",
    )
    .bind(row.id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn record_outbox_retry(
    pool: &PgPool,
    row: &ClaimedOutboxRow,
    err: &OutboxError,
) -> Result<(), OutboxError> {
    let next_attempts = row.attempts.saturating_add(1);
    let backoff_secs = retry_backoff_secs(row.attempts);

    if next_attempts >= MAX_OUTBOX_ATTEMPTS {
        tracing::error!(
            outbox_id = %row.id,
            event_type = %row.event_type,
            attempts = next_attempts,
            error = %err,
            "outbox event permanently failed"
        );
        sqlx::query(
            "UPDATE outbox_events \
             SET attempts = $2, status = 'failed', updated_at = now() \
             WHERE id = $1",
        )
        .bind(row.id)
        .bind(next_attempts)
        .execute(pool)
        .await?;
    } else {
        tracing::warn!(
            outbox_id = %row.id,
            event_type = %row.event_type,
            attempts = next_attempts,
            backoff_secs,
            error = %err,
            "outbox event dispatch failed; scheduling retry"
        );
        sqlx::query(
            "UPDATE outbox_events \
             SET attempts = $2, \
                 available_at = now() + ($3 * interval '1 second'), \
                 updated_at = now() \
             WHERE id = $1",
        )
        .bind(row.id)
        .bind(next_attempts)
        .bind(backoff_secs)
        .execute(pool)
        .await?;
    }

    Ok(())
}

/// `min(2^attempts, 60)` seconds.
pub(crate) fn retry_backoff_secs(attempts: i32) -> i64 {
    let exp = u32::try_from(attempts.max(0)).unwrap_or(6).min(6);
    1_i64
        .checked_shl(exp)
        .unwrap_or(MAX_BACKOFF_SECS)
        .min(MAX_BACKOFF_SECS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_scales_exponentially_and_caps_at_60_seconds() {
        assert_eq!(retry_backoff_secs(0), 1);
        assert_eq!(retry_backoff_secs(1), 2);
        assert_eq!(retry_backoff_secs(2), 4);
        assert_eq!(retry_backoff_secs(5), 32);
        assert_eq!(retry_backoff_secs(6), 60);
        assert_eq!(retry_backoff_secs(9), 60);
    }
}
