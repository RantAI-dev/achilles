//! The outbox dispatcher: claims up to 100 committed pending rows in one transaction, delivers
//! each by its `delivery_mode` in id order, retries a failed delivery with backoff, and commits the
//! batch once.
//!
//! A row whose outcome cannot be recorded even outside the batch is set aside in memory and
//! skipped by `claim` until its hold expires, so the rows behind it still go out. It stays
//! `pending`, so a restart or the expiry tries it again.
//!
//! One commit per row cost a WAL flush per event, and on a busy disk the dispatcher fell many seconds
//! behind (W3-15: 40 to 95 rows/s on staging under disk load, most of the time in COMMIT).

use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_core::time::system_time_from_epoch_ms;
use sqlx::{Acquire, PgExecutor, PgPool, Postgres, Row, Transaction};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::catch_panic::CatchUnwind;
use super::router::{ClaimedOutboxRow, Delivery, OutboxRouter};
use super::set_aside::SetAside;
use super::{DeliveryMode, Fanout, OutboxError, RealtimeEvent};
use crate::retry::retry_backoff_secs;

const DISPATCH_BATCH_LIMIT: usize = 100;
const DISPATCH_POLL_INTERVAL: Duration = Duration::from_secs(1);
const MAX_OUTBOX_ATTEMPTS: i32 = 10;
const SET_ASIDE_FOR: Duration = Duration::from_secs(600);

/// Runs the background outbox dispatcher until `shutdown` becomes `true`.
///
/// Wakes on `wake` or every 1 second, and processes batches of up to 100 rows, one transaction
/// each, while full batches keep coming. Each batch that claimed a row, whatever its mode, also
/// wakes `claimed`, which the notification consumer waits on: a row the dispatcher can claim is
/// committed, so the consumer can read it too.
pub async fn run_dispatcher(
    pool: PgPool,
    router: Arc<OutboxRouter>,
    wake: Arc<Notify>,
    claimed: Arc<Notify>,
    fanout: Arc<dyn Fanout>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut set_aside = SetAside::new(SET_ASIDE_FOR);
    loop {
        if *shutdown.borrow() {
            break;
        }

        let drained_full_batch = match process_outbox_batch_with(
            &pool,
            &router,
            fanout.as_ref(),
            DISPATCH_BATCH_LIMIT,
            &mut set_aside,
        )
        .await
        {
            Ok(count) => {
                if count > 0 {
                    claimed.notify_one();
                }
                count == DISPATCH_BATCH_LIMIT
            }
            Err(err) => {
                tracing::warn!(error = %err, "outbox dispatcher batch error");
                false
            }
        };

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
/// Returns `Ok(true)` if a row was claimed (delivered, scheduled for retry, failed closed, or
/// set aside with nothing recorded because its outcome could not be written), or `Ok(false)` when
/// no pending row is currently due.
pub async fn process_one_outbox_row(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
) -> Result<bool, OutboxError> {
    Ok(process_outbox_batch(pool, router, fanout, 1).await? > 0)
}

/// Claims up to `limit` due pending rows in id order in one transaction, processes each in that
/// order, and commits once. Returns how many rows it claimed.
///
/// A delivered row is marked `published`. A handler error schedules the row's retry in the same
/// transaction, so the rest of the batch still commits. A panic, or an error that leaves the
/// transaction unusable, drops the whole transaction: every row of the batch stays `pending` and
/// is delivered again (at least once). The failing row's retry, and the retries and fail-closed
/// marks the rollback undid, are then recorded on their own, so a row that always fails still
/// reaches the attempt limit instead of stopping every batch behind it. Rows after it were never
/// sent.
///
/// A row whose outcome cannot be recorded even outside the batch is set aside for this call only:
/// it stays `pending` with nothing recorded, and the next call claims it first again like any
/// other row. Callers that keep one `SetAside` across calls (as `run_dispatcher` does) skip it
/// until its hold expires instead, so it cannot stall the rows behind it.
pub async fn process_outbox_batch(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
    limit: usize,
) -> Result<usize, OutboxError> {
    process_outbox_batch_with(
        pool,
        router,
        fanout,
        limit,
        &mut SetAside::new(Duration::ZERO),
    )
    .await
}

/// Like [`process_outbox_batch`], but rows held in `set_aside` are excluded from the claim until
/// their hold expires, and a row whose outcome cannot be recorded outside the batch is set aside
/// in it. Expired entries are dropped at the start of the batch.
pub async fn process_outbox_batch_with(
    pool: &PgPool,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
    limit: usize,
    set_aside: &mut SetAside,
) -> Result<usize, OutboxError> {
    let excluded = set_aside.active_ids(Instant::now());
    let mut tx = pool.begin().await?;
    let rows = claim(&mut tx, limit, &excluded).await?;
    if rows.is_empty() {
        return Ok(0);
    }

    let mut recorded: Vec<Outcome<'_>> = Vec::new();
    for row in &rows {
        let failure = match CatchUnwind::wrap(deliver(&mut tx, row, router, fanout)).await {
            Ok(Ok(())) => continue,
            Ok(Err(DeliverError::Row(err))) => err,
            Ok(Err(DeliverError::Aborted(err))) => {
                tracing::warn!(
                    outbox_id = %row.id,
                    event_type = %row.event_type,
                    error = %err,
                    "outbox delivery broke the batch transaction; scheduling retry"
                );
                abandon_batch(pool, tx, recorded, Outcome::Retry(row, err), set_aside).await?;
                return Ok(rows.len());
            }
            Err(panic_msg) => {
                tracing::error!(
                    outbox_id = %row.id,
                    event_type = %row.event_type,
                    panic_msg = %panic_msg,
                    "outbox delivery panicked; scheduling retry"
                );
                let outcome = Outcome::Retry(row, OutboxError::HandlerPanicked(panic_msg));
                abandon_batch(pool, tx, recorded, outcome, set_aside).await?;
                return Ok(rows.len());
            }
        };

        let outcome = if let OutboxError::UnknownAggregate(aggregate_type) = &failure {
            // Fail closed: nobody receives a row no handler can route, and a retry cannot help
            // because handlers are registered once at boot. Marked in the claiming transaction,
            // so no other dispatcher sees the row pending in between.
            tracing::error!(
                outbox_id = %row.id,
                event_type = %row.event_type,
                aggregate_type = %aggregate_type,
                "outbox event has no handler for its aggregate type; failed closed"
            );
            Outcome::FailedClosed(row)
        } else {
            Outcome::Retry(row, failure)
        };
        if let Err(err) = outcome.record(&mut *tx).await {
            tracing::warn!(
                outbox_id = %row.id,
                error = %err,
                "recording an outbox retry broke the batch transaction"
            );
            abandon_batch(pool, tx, recorded, outcome, set_aside).await?;
            return Ok(rows.len());
        }
        recorded.push(outcome);
    }

    tx.commit().await?;
    Ok(rows.len())
}

/// A row the batch did not publish, and what the batch wrote for it.
enum Outcome<'a> {
    Retry(&'a ClaimedOutboxRow, OutboxError),
    FailedClosed(&'a ClaimedOutboxRow),
}

impl Outcome<'_> {
    fn row(&self) -> &ClaimedOutboxRow {
        match self {
            Self::Retry(row, _) | Self::FailedClosed(row) => row,
        }
    }

    async fn record(&self, executor: impl PgExecutor<'_>) -> Result<(), OutboxError> {
        match self {
            Self::Retry(row, err) => record_outbox_retry(executor, row, err).await,
            Self::FailedClosed(row) => {
                sqlx::query(
                    "UPDATE outbox_events \
                     SET attempts = attempts + 1, status = 'failed', updated_at = now() \
                     WHERE id = $1",
                )
                .bind(row.id)
                .execute(executor)
                .await?;
                Ok(())
            }
        }
    }
}

/// Rolls the batch back and records, outside it, what the rollback undid plus `last`.
///
/// A write that fails even here sets its row aside in `set_aside` and is logged once at error:
/// PostgreSQL cannot store anything about a row no UPDATE of which succeeds, and returning the
/// error would leave the row first in every later claim, stalling the rows behind it. Every
/// failed write here leads to a set-aside, so this returns `Ok` and the caller carries on with
/// the next batch; the set-aside row stays `pending`, so a restart or its hold expiring tries
/// it again.
async fn abandon_batch(
    pool: &PgPool,
    tx: Transaction<'_, Postgres>,
    mut recorded: Vec<Outcome<'_>>,
    last: Outcome<'_>,
    set_aside: &mut SetAside,
) -> Result<(), OutboxError> {
    drop(tx);
    recorded.push(last);
    // Every write is tried: one failure must not leave the rows after it without their attempt.
    for outcome in &recorded {
        if let Err(err) = outcome.record(pool).await {
            let id = outcome.row().id;
            tracing::error!(
                outbox_id = %id,
                error = %err,
                "outbox row set aside: its outcome could not be recorded"
            );
            set_aside.set_aside(id, Instant::now());
        }
    }
    Ok(())
}

/// How a row's delivery failed: `Row` leaves the batch's transaction usable, `Aborted` does not.
enum DeliverError {
    Row(OutboxError),
    Aborted(OutboxError),
}

fn aborted(err: impl Into<OutboxError>) -> DeliverError {
    DeliverError::Aborted(err.into())
}

/// The claim statement run by `claim`, exposed so the plan test EXPLAINs exactly what runs.
#[doc(hidden)]
pub const CLAIM_SQL: &str = "SELECT id, org_id, event_type, aggregate_type, aggregate_id, delivery_mode, \
        target_org_id, target_user_id, payload, attempts, thread_seq, quoted_thread_seq, \
        trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms \
 FROM outbox_events \
 WHERE status = 'pending' AND available_at <= now() \
   AND NOT (id = ANY($2::uuid[])) \
 ORDER BY id ASC \
 LIMIT $1 \
 FOR UPDATE SKIP LOCKED";

async fn claim(
    tx: &mut Transaction<'_, Postgres>,
    limit: usize,
    excluded: &[Uuid],
) -> Result<Vec<ClaimedOutboxRow>, OutboxError> {
    let rows = sqlx::query(CLAIM_SQL)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .bind(excluded)
        .fetch_all(&mut **tx)
        .await?;

    rows.iter().map(claimed_row).collect()
}

fn claimed_row(row: &sqlx::postgres::PgRow) -> Result<ClaimedOutboxRow, OutboxError> {
    let mode: String = row.try_get("delivery_mode")?;
    let target_org_id: Option<Uuid> = row.try_get("target_org_id")?;
    let target_user_id: Option<Uuid> = row.try_get("target_user_id")?;
    Ok(ClaimedOutboxRow {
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
    })
}

/// Resolves the row's deliveries, calls `Fanout` for each while the row is still `pending`, then
/// marks the row `published`. The caller commits afterwards: a failure or a crash between Fanout
/// and the commit leaves the row `pending`, so the event is re-sent (at least once), never lost.
///
/// Only the handler runs in a savepoint, so its error leaves the batch's transaction usable. A
/// read-only savepoint takes no subtransaction id; one that wrote for each of 100 rows would pass
/// the 64 PostgreSQL caches per backend and slow every other session's snapshots until the commit.
async fn deliver(
    tx: &mut Transaction<'_, Postgres>,
    row: &ClaimedOutboxRow,
    router: &OutboxRouter,
    fanout: &dyn Fanout,
) -> Result<(), DeliverError> {
    let deliveries = match row.delivery_mode {
        DeliveryMode::Aggregate => {
            let handler = router.handler(&row.aggregate_type).ok_or_else(|| {
                DeliverError::Row(OutboxError::UnknownAggregate(row.aggregate_type.clone()))
            })?;
            let mut savepoint = (&mut **tx).begin().await.map_err(aborted)?;
            match handler.deliveries(&mut savepoint, row).await {
                Ok(deliveries) => {
                    savepoint.commit().await.map_err(aborted)?;
                    deliveries
                }
                Err(err) => {
                    if let Err(rollback_err) = savepoint.rollback().await {
                        // The retry records the rollback error; keep the handler's reason too.
                        tracing::warn!(
                            outbox_id = %row.id,
                            error = %err,
                            "outbox handler failed and its savepoint could not roll back"
                        );
                        return Err(aborted(rollback_err));
                    }
                    return Err(DeliverError::Row(err));
                }
            }
        }
        DeliveryMode::Targeted => {
            let (org_id, user_id) =
                row.target
                    .ok_or(DeliverError::Row(OutboxError::InvalidEvent(
                        "a targeted event needs a target",
                    )))?;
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

    // Outside any savepoint: a failure here aborts the batch's transaction.
    sqlx::query(
        "UPDATE outbox_events \
         SET status = 'published', published_at = now(), updated_at = now() \
         WHERE id = $1",
    )
    .bind(row.id)
    .execute(&mut **tx)
    .await
    .map_err(aborted)?;
    Ok(())
}

async fn record_outbox_retry(
    executor: impl PgExecutor<'_>,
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
        .execute(executor)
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
        .execute(executor)
        .await?;
    }

    Ok(())
}
