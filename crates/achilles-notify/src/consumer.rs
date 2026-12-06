//! Outbox consumer loop: cursor-ordered `(tx_id, id)` scanning below `pg_snapshot_xmin`,
//! per-event savepoints, failure retries, lag warning, and post-commit live publishing.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::error::NotifyError;
use crate::fanout::{self, FrameBody, PendingFrame};
use crate::registry::NotificationRegistry;
use crate::retry;
use crate::settings::is_dnd_active_in_tx;
use crate::source::{Recipient, SourceAction, SourceError, SourceEvent};
use crate::store::{self, UpsertOutcome};
use crate::types::NotificationPublisher;
use achilles_core::time::system_time_from_epoch_ms;

const POLL_INTERVAL: Duration = Duration::from_millis(500);
const BATCH_LIMIT: i64 = 500;
const LAG_THRESHOLD_MS: i64 = 60_000;
const LAG_CHECK_INTERVAL: Duration = Duration::from_secs(60);
const PRUNE_BATCH: i64 = 100;
/// First re-poll delay after a scan that left committed rows past the cursor, which are held back
/// by `pg_snapshot_xmin`. It doubles on each held scan that scanned no rows, up to the poll
/// interval, and restarts at this delay after a held scan whose scanned rows advanced the cursor.
const HELD_FIRST_RETRY: Duration = Duration::from_millis(25);

/// What one consumer batch saw.
#[derive(Default)]
struct Scan {
    /// Outbox rows scanned past the cursor.
    rows: usize,
    /// Whether committed rows past the cursor remain unread, nearly always because an older
    /// transaction anywhere in the cluster has not ended (`tx_id` at or above `pg_snapshot_xmin`).
    held: bool,
}

/// Next held re-poll delay after a `scan`, given the previous delay.
///
/// A held scan whose scanned rows advanced the cursor restarts the backoff at
/// [`HELD_FIRST_RETRY`] instead of doubling. A held scan that scanned no rows
/// doubles the previous delay, capped at `poll_interval`. A scan that is not
/// held clears the backoff.
fn next_held_retry(
    previous: Option<Duration>,
    scan: &Scan,
    poll_interval: Duration,
) -> Option<Duration> {
    if !scan.held {
        return None;
    }
    if scan.rows > 0 {
        return Some(HELD_FIRST_RETRY);
    }
    match previous {
        None => Some(HELD_FIRST_RETRY),
        Some(d) => Some((d * 2).min(poll_interval)),
    }
}

struct OutboxRow {
    id: Uuid,
    tx_id: String,
    event_type: String,
    org_id: Option<Uuid>,
    aggregate_type: String,
    aggregate_id: Uuid,
    target_org_id: Option<Uuid>,
    target_user_id: Option<Uuid>,
    payload: Value,
    created_at_ms: i64,
}

/// Runs the notification outbox consumer loop until `shutdown` becomes `true`.
///
/// Polls when `wake` is notified (the dispatcher claimed a committed row), every 500 ms otherwise,
/// and again immediately after a full 500-row batch. While committed rows are held back by an older
/// open transaction, it re-polls after 25 ms, doubling up to 500 ms on each held scan that scanned
/// no rows and restarting at 25 ms after a held scan whose scanned rows advanced the cursor, so
/// a row a wake announced is read soon after that transaction ends instead of on a later poll.
pub async fn run_consumer(
    pool: PgPool,
    registry: Arc<NotificationRegistry>,
    publisher: Arc<dyn NotificationPublisher>,
    wake: Arc<Notify>,
    shutdown: watch::Receiver<bool>,
) {
    run_consumer_every(pool, registry, publisher, wake, POLL_INTERVAL, shutdown).await;
}

/// [`run_consumer`] with its fallback poll interval as a parameter, so a test can tell a wake from
/// a poll.
pub async fn run_consumer_every(
    pool: PgPool,
    registry: Arc<NotificationRegistry>,
    publisher: Arc<dyn NotificationPublisher>,
    wake: Arc<Notify>,
    poll_interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut last_lag_check: Option<Instant> = None;
    let mut held_retry: Option<Duration> = None;

    loop {
        if *shutdown.borrow() {
            break;
        }

        let scan = match poll_once_with_lag(
            &pool,
            registry.as_ref(),
            publisher.as_ref(),
            &mut last_lag_check,
        )
        .await
        {
            Ok(scan) => scan,
            Err(err) => {
                tracing::warn!(error = %err, "notification consumer batch error");
                Scan::default()
            }
        };

        held_retry = next_held_retry(held_retry, &scan, poll_interval);

        if i64::try_from(scan.rows).unwrap_or(i64::MAX) >= BATCH_LIMIT {
            continue;
        }

        tokio::select! {
            () = wake.notified() => {}
            () = tokio::time::sleep(held_retry.unwrap_or(poll_interval)) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
        }
    }
}

/// Executes one consumer batch (retry pass + new outbox scan up to 500 rows) and publishes
/// resulting events after commit. Returns the number of newly scanned outbox rows.
pub async fn poll_once(
    pool: &PgPool,
    registry: &NotificationRegistry,
    publisher: &dyn NotificationPublisher,
) -> Result<usize, NotifyError> {
    let mut unused_lag_check = None;
    poll_once_with_lag(pool, registry, publisher, &mut unused_lag_check)
        .await
        .map(|scan| scan.rows)
}

async fn poll_once_with_lag(
    pool: &PgPool,
    registry: &NotificationRegistry,
    publisher: &dyn NotificationPublisher,
    last_lag_check: &mut Option<Instant>,
) -> Result<Scan, NotifyError> {
    let mut tx = pool.begin().await?;

    let Some(cursor_row) = sqlx::query(
        "SELECT last_tx_id::text AS last_tx_id, last_id \
         FROM outbox_consumers \
         WHERE name = 'notify' \
         FOR UPDATE",
    )
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(Scan::default());
    };

    let mut last_tx_id: String = cursor_row.try_get("last_tx_id")?;
    let mut last_id: Uuid = cursor_row.try_get("last_id")?;
    let mut post_commit: Vec<PendingFrame> = Vec::new();

    process_due_retries(&mut tx, registry, &mut post_commit).await?;

    let rows = fetch_outbox_batch(&mut tx, &last_tx_id, last_id, BATCH_LIMIT).await?;
    let scanned_count = rows.len();

    for row in &rows {
        if registry.sources_for(&row.event_type).next().is_some() {
            sqlx::raw_sql("SAVEPOINT notify_event")
                .execute(&mut *tx)
                .await?;
            match ingest_event(&mut tx, registry, row).await {
                Ok(mut events) => {
                    sqlx::raw_sql("RELEASE SAVEPOINT notify_event")
                        .execute(&mut *tx)
                        .await?;
                    post_commit.append(&mut events);
                }
                Err(err) => {
                    sqlx::raw_sql("ROLLBACK TO SAVEPOINT notify_event")
                        .execute(&mut *tx)
                        .await?;
                    sqlx::raw_sql("RELEASE SAVEPOINT notify_event")
                        .execute(&mut *tx)
                        .await?;
                    retry::record_initial_failure(&mut tx, row.id).await?;
                    tracing::warn!(
                        event_id = %row.id,
                        event_type = %row.event_type,
                        error = %err,
                        "notification ingest failed; scheduled retry"
                    );
                }
            }
        }
    }

    if let Some(last) = rows.last() {
        last_tx_id.clone_from(&last.tx_id);
        last_id = last.id;
        sqlx::query(
            "UPDATE outbox_consumers \
             SET last_tx_id = $1::text::xid8, last_id = $2, updated_at = now() \
             WHERE name = 'notify'",
        )
        .bind(&last_tx_id)
        .bind(last_id)
        .execute(&mut *tx)
        .await?;
    }

    // A full batch re-polls at once anyway, so the held check runs only on a short one.
    let held = i64::try_from(scanned_count).unwrap_or(i64::MAX) < BATCH_LIMIT
        && rows_held(&mut tx, &last_tx_id, last_id).await?;

    // The lag probe and the dead-failure prune run at most once a minute, not on every 500 ms poll.
    if last_lag_check.is_none_or(|t| t.elapsed() >= LAG_CHECK_INTERVAL) {
        *last_lag_check = Some(Instant::now());
        retry::prune_dead_failures(&mut tx, PRUNE_BATCH).await?;
        check_lag(&mut tx, &last_tx_id, last_id).await?;
    }

    tx.commit().await?;

    fanout::publish_pending(pool, registry, publisher, post_commit).await;

    // `rows` is the scanned count; a non-zero count advanced the cursor past those rows.
    Ok(Scan {
        rows: scanned_count,
        held,
    })
}

async fn process_due_retries(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    registry: &NotificationRegistry,
    post_commit: &mut Vec<PendingFrame>,
) -> Result<(), NotifyError> {
    let failures = retry::fetch_due_failures(&mut *tx, BATCH_LIMIT).await?;
    for failure in failures {
        let Some(row) = fetch_outbox_by_id(&mut *tx, failure.event_id).await? else {
            retry::delete_failure(&mut *tx, failure.id).await?;
            continue;
        };

        sqlx::raw_sql("SAVEPOINT notify_event")
            .execute(&mut **tx)
            .await?;
        match ingest_event(&mut *tx, registry, &row).await {
            Ok(mut events) => {
                sqlx::raw_sql("RELEASE SAVEPOINT notify_event")
                    .execute(&mut **tx)
                    .await?;
                retry::delete_failure(&mut *tx, failure.id).await?;
                post_commit.append(&mut events);
            }
            Err(err) => {
                sqlx::raw_sql("ROLLBACK TO SAVEPOINT notify_event")
                    .execute(&mut **tx)
                    .await?;
                sqlx::raw_sql("RELEASE SAVEPOINT notify_event")
                    .execute(&mut **tx)
                    .await?;
                let next_attempts =
                    retry::record_retry_failure(&mut *tx, failure.id, failure.attempts).await?;
                if next_attempts >= retry::MAX_INGEST_ATTEMPTS {
                    tracing::error!(
                        event_id = %failure.event_id,
                        attempts = next_attempts,
                        error = %err,
                        "notification ingest permanently failed"
                    );
                } else {
                    tracing::warn!(
                        event_id = %failure.event_id,
                        attempts = next_attempts,
                        error = %err,
                        "notification ingest retry failed"
                    );
                }
            }
        }
    }
    Ok(())
}

async fn ingest_event(
    conn: &mut PgConnection,
    registry: &NotificationRegistry,
    row: &OutboxRow,
) -> Result<Vec<PendingFrame>, SourceError> {
    let occurred_at = system_time_from_epoch_ms(row.created_at_ms);
    let source_event = SourceEvent {
        id: row.id,
        event_type: &row.event_type,
        org_id: row.org_id,
        aggregate_type: &row.aggregate_type,
        aggregate_id: row.aggregate_id,
        target: match (row.target_org_id, row.target_user_id) {
            (Some(org_id), Some(user_id)) => Some(Recipient { org_id, user_id }),
            _ => None,
        },
        payload: &row.payload,
        occurred_at,
    };

    // Frames are queued without a count. The count is taken after commit (fanout::publish_pending).
    let mut frames = Vec::new();
    for source in registry.sources_for(&row.event_type) {
        let actions = source.on_event(&mut *conn, &source_event).await?;
        for action in actions {
            match action {
                SourceAction::Notify(draft) => {
                    if draft.actor_id == Some(draft.recipient.user_id) {
                        tracing::info!(
                            reason = "actor_is_recipient",
                            source = source.key(),
                            kind = draft.kind,
                            "notification draft dropped"
                        );
                        continue;
                    }

                    let Some(viewer) = fanout::active_viewer(&mut *conn, draft.recipient).await?
                    else {
                        tracing::info!(
                            reason = "inactive_recipient",
                            source = source.key(),
                            kind = draft.kind,
                            "notification draft dropped"
                        );
                        continue;
                    };

                    let visible = source
                        .visible(&viewer, std::slice::from_ref(&draft.target))
                        .await?;
                    if visible.first().copied() != Some(true) {
                        tracing::info!(
                            reason = "not_visible",
                            source = source.key(),
                            kind = draft.kind,
                            "notification draft dropped"
                        );
                        continue;
                    }

                    let is_silent = is_dnd_active_in_tx(
                        &mut *conn,
                        draft.recipient.org_id,
                        draft.recipient.user_id,
                    )
                    .await?;

                    let Some(outcome) = store::upsert_notification_in_tx(
                        &mut *conn,
                        source.key(),
                        row.id,
                        occurred_at,
                        is_silent,
                        &draft,
                    )
                    .await?
                    else {
                        continue;
                    };

                    let body = match outcome {
                        UpsertOutcome::Created(stored) => FrameBody::Upsert {
                            event_type: "notification.created",
                            notification: Box::new(stored.into_wire(false)),
                        },
                        UpsertOutcome::Updated {
                            row: stored,
                            replaced_preview,
                        } => {
                            let mut notification = stored.into_wire(false);
                            if !replaced_preview {
                                // The stored preview did not change, so a toast on this frame
                                // would repeat stale text; the count still updates in place.
                                notification.is_silent = true;
                            }
                            FrameBody::Upsert {
                                event_type: "notification.updated",
                                notification: Box::new(notification),
                            }
                        }
                    };
                    frames.push(PendingFrame { viewer, body });
                }
                SourceAction::MarkRead {
                    recipient,
                    kind,
                    group_key,
                    up_to_seq,
                } => {
                    let closed = store::close_group_read_in_tx(
                        &mut *conn,
                        recipient.org_id,
                        recipient.user_id,
                        source.key(),
                        kind,
                        &group_key,
                        up_to_seq,
                    )
                    .await?;
                    fanout::queue_read(&mut *conn, &mut frames, recipient, closed).await?;
                }
                SourceAction::MarkReadByParent {
                    recipient,
                    kind,
                    parent_id,
                    up_to_seq,
                } => {
                    let closed = store::close_thread_replies_read_in_tx(
                        &mut *conn,
                        recipient.org_id,
                        recipient.user_id,
                        source.key(),
                        kind,
                        parent_id,
                        up_to_seq,
                    )
                    .await?;
                    fanout::queue_read(&mut *conn, &mut frames, recipient, closed).await?;
                }
                SourceAction::Recount { recipient } => {
                    if let Some(viewer) = fanout::active_viewer(&mut *conn, recipient).await? {
                        frames.push(PendingFrame {
                            viewer,
                            body: FrameBody::Restricted,
                        });
                    }
                }
            }
        }
    }

    Ok(frames)
}

async fn fetch_outbox_batch(
    conn: &mut PgConnection,
    last_tx_id: &str,
    last_id: Uuid,
    limit: i64,
) -> Result<Vec<OutboxRow>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT oe.id, oe.tx_id::text AS tx_id, oe.event_type, oe.org_id, \
                oe.aggregate_type, oe.aggregate_id, oe.target_org_id, oe.target_user_id, \
                oe.payload, \
                trunc(extract(epoch FROM oe.created_at) * 1000)::bigint AS created_at_ms \
         FROM outbox_events oe \
         WHERE (oe.tx_id, oe.id) > ($1::text::xid8, $2::uuid) \
           AND oe.tx_id < pg_snapshot_xmin(pg_current_snapshot()) \
         ORDER BY oe.tx_id ASC, oe.id ASC \
         LIMIT $3",
    )
    .bind(last_tx_id)
    .bind(last_id)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;

    rows.iter().map(parse_outbox_row).collect()
}

/// Whether committed outbox rows past the cursor remain after the batch. Mostly these wait for
/// `pg_snapshot_xmin` to pass them. There is deliberately no xmin test here: this statement takes a
/// newer snapshot than the batch did, so a holder that ended in between would hide a row the batch
/// skipped. A row of a transaction still in progress is invisible here, so it does not count.
async fn rows_held(
    conn: &mut PgConnection,
    last_tx_id: &str,
    last_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM outbox_events oe \
             WHERE (oe.tx_id, oe.id) > ($1::text::xid8, $2::uuid))",
    )
    .bind(last_tx_id)
    .bind(last_id)
    .fetch_one(&mut *conn)
    .await
}

async fn fetch_outbox_by_id(
    conn: &mut PgConnection,
    event_id: Uuid,
) -> Result<Option<OutboxRow>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT oe.id, oe.tx_id::text AS tx_id, oe.event_type, oe.org_id, \
                oe.aggregate_type, oe.aggregate_id, oe.target_org_id, oe.target_user_id, \
                oe.payload, \
                trunc(extract(epoch FROM oe.created_at) * 1000)::bigint AS created_at_ms \
         FROM outbox_events oe \
         WHERE oe.id = $1",
    )
    .bind(event_id)
    .fetch_optional(&mut *conn)
    .await?;

    row.as_ref().map(parse_outbox_row).transpose()
}

fn parse_outbox_row(row: &sqlx::postgres::PgRow) -> Result<OutboxRow, sqlx::Error> {
    Ok(OutboxRow {
        id: row.try_get("id")?,
        tx_id: row.try_get("tx_id")?,
        event_type: row.try_get("event_type")?,
        org_id: row.try_get("org_id")?,
        aggregate_type: row.try_get("aggregate_type")?,
        aggregate_id: row.try_get("aggregate_id")?,
        target_org_id: row.try_get("target_org_id")?,
        target_user_id: row.try_get("target_user_id")?,
        payload: row.try_get("payload")?,
        created_at_ms: row.try_get("created_at_ms")?,
    })
}

async fn check_lag(
    conn: &mut PgConnection,
    last_tx_id: &str,
    last_id: Uuid,
) -> Result<(), sqlx::Error> {
    let lag_ms: Option<i64> = sqlx::query_scalar(
        "SELECT trunc(extract(epoch FROM (now() - min(oe.created_at))) * 1000)::bigint \
         FROM outbox_events oe \
         WHERE (oe.tx_id, oe.id) > ($1::text::xid8, $2::uuid)",
    )
    .bind(last_tx_id)
    .bind(last_id)
    .fetch_one(&mut *conn)
    .await?;

    if let Some(lag_ms) = lag_ms
        && lag_ms > LAG_THRESHOLD_MS
    {
        tracing::warn!(lag_ms, "notification ingest lagging");
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    fn scan(rows: usize, held: bool) -> Scan {
        Scan { rows, held }
    }

    #[test]
    fn first_held_scan_waits_the_first_retry() {
        assert_eq!(
            next_held_retry(None, &scan(0, true), POLL_INTERVAL),
            Some(HELD_FIRST_RETRY)
        );
    }

    #[test]
    fn held_scan_that_scans_no_rows_doubles() {
        let first = next_held_retry(None, &scan(0, true), POLL_INTERVAL);
        assert_eq!(first, Some(HELD_FIRST_RETRY));
        let second = next_held_retry(first, &scan(0, true), POLL_INTERVAL);
        assert_eq!(second, Some(HELD_FIRST_RETRY * 2));
        let third = next_held_retry(second, &scan(0, true), POLL_INTERVAL);
        assert_eq!(third, Some(HELD_FIRST_RETRY * 4));
    }

    #[test]
    fn held_scan_that_advances_the_cursor_restarts_at_first_retry() {
        // Held scan that scanned no rows, then a held scan whose scanned rows
        // advanced the cursor: the backoff resets instead of doubling further.
        let first = next_held_retry(None, &scan(0, true), POLL_INTERVAL);
        assert_eq!(first, Some(HELD_FIRST_RETRY));
        let doubled = next_held_retry(first, &scan(0, true), POLL_INTERVAL);
        assert_eq!(doubled, Some(HELD_FIRST_RETRY * 2));
        let reset = next_held_retry(doubled, &scan(3, true), POLL_INTERVAL);
        assert_eq!(reset, Some(HELD_FIRST_RETRY));
    }

    #[test]
    fn full_batch_clears_backoff_so_next_held_scan_starts_fresh() {
        // A full batch is not held, so it clears a doubled backoff instead of
        // leaving it to carry over into the next held scan.
        let doubled = Some(HELD_FIRST_RETRY * 4);
        let cleared = next_held_retry(doubled, &scan(BATCH_LIMIT as usize, false), POLL_INTERVAL);
        assert_eq!(cleared, None);
        let next = next_held_retry(cleared, &scan(0, true), POLL_INTERVAL);
        assert_eq!(next, Some(HELD_FIRST_RETRY));
    }

    #[test]
    fn first_retry_is_not_capped_by_poll_interval() {
        // The first retry delay is always HELD_FIRST_RETRY, as before, even if
        // the fallback poll interval is shorter.
        let tiny_poll = Duration::from_millis(5);
        let reset = next_held_retry(Some(HELD_FIRST_RETRY * 2), &scan(2, true), tiny_poll);
        assert_eq!(reset, Some(HELD_FIRST_RETRY));
        let first = next_held_retry(None, &scan(0, true), tiny_poll);
        assert_eq!(first, Some(HELD_FIRST_RETRY));
    }

    #[test]
    fn unheld_scan_clears_the_backoff() {
        let held = next_held_retry(None, &scan(0, true), POLL_INTERVAL);
        assert_eq!(held, Some(HELD_FIRST_RETRY));
        assert_eq!(next_held_retry(held, &scan(0, false), POLL_INTERVAL), None);
        assert_eq!(
            next_held_retry(Some(HELD_FIRST_RETRY * 2), &scan(5, false), POLL_INTERVAL),
            None
        );
    }
}
