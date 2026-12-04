//! Transactional outbox insertion and background dispatcher loop.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::error::MessageError;
use crate::queries::fetch_conversation;
use crate::types::Conversation;

const DISPATCH_BATCH_LIMIT: usize = 100;
const DISPATCH_POLL_INTERVAL: Duration = Duration::from_secs(1);
const MAX_OUTBOX_ATTEMPTS: i32 = 10;
const MAX_BACKOFF_SECS: i64 = 60;

/// Domain event emitted to a user over the realtime gateway.
#[derive(Clone, Debug, PartialEq)]
pub struct RealtimeEvent {
    pub id: Uuid,
    pub event_type: String,
    pub occurred_at: SystemTime,
    pub tenant_id: Uuid,
    pub data: Value,
}

/// Sink for delivering domain events to a single `(org_id, user_id)` without coupling
/// `achilles-message` to `achilles-realtime`.
pub trait Fanout: Send + Sync {
    /// Publishes `event` to every ready socket of `(org_id, user_id)`.
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationCreatedData {
    conversation: Conversation,
}

pub(crate) struct NewOutboxEvent {
    pub id: Uuid,
    pub org_id: Option<Uuid>,
    pub event_type: &'static str,
    pub conversation_id: Uuid,
    pub target: Option<(Uuid, Uuid)>,
    pub payload: Value,
    pub timestamp_from_send_lock: bool,
}

pub(crate) async fn insert_outbox_event(
    conn: &mut PgConnection,
    event: NewOutboxEvent,
) -> Result<(), MessageError> {
    let (target_org_id, target_user_id) = match event.target {
        Some((org, user)) => (Some(org), Some(user)),
        None => (None, None),
    };
    let sql = if event.timestamp_from_send_lock {
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, \
          payload, status, attempts, available_at, created_at, updated_at) \
         VALUES ($1, $2, $3, 'conversation', $4, $5, $6, $7, 'pending', 0, \
                 clock_timestamp(), clock_timestamp(), clock_timestamp())"
    } else {
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, \
          payload, status, attempts, available_at, created_at, updated_at) \
         VALUES ($1, $2, $3, 'conversation', $4, $5, $6, $7, 'pending', 0, now(), now(), now())"
    };

    sqlx::query(sql)
        .bind(event.id)
        .bind(event.org_id)
        .bind(event.event_type)
        .bind(event.conversation_id)
        .bind(target_org_id)
        .bind(target_user_id)
        .bind(event.payload)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Runs the background outbox dispatcher until `shutdown` becomes `true`.
///
/// Wakes on `notify` or every 1 second, draining batches of up to 100 rows per wake while
/// pending rows remain.
pub async fn run_dispatcher(
    pool: PgPool,
    notify: Arc<Notify>,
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
            match process_one_outbox_row(&pool, fanout.as_ref()).await {
                Ok(true) => {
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
            () = notify.notified() => {}
            () = tokio::time::sleep(DISPATCH_POLL_INTERVAL) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
        }
    }
}

struct PendingOutboxRow {
    id: Uuid,
    event_type: String,
    aggregate_id: Uuid,
    target_org_id: Option<Uuid>,
    target_user_id: Option<Uuid>,
    payload: Value,
    attempts: i32,
    created_at_ms: i64,
}

/// Claims and processes a single due pending row in its own transaction.
///
/// Returns `Ok(true)` if a row was claimed (whether published or scheduled for retry), or
/// `Ok(false)` when no pending row is currently due.
pub async fn process_one_outbox_row(
    pool: &PgPool,
    fanout: &dyn Fanout,
) -> Result<bool, MessageError> {
    let mut tx = pool.begin().await?;
    let maybe_row = sqlx::query(
        "SELECT id, event_type, aggregate_id, target_org_id, target_user_id, payload, attempts, \
                trunc(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms \
         FROM outbox_events \
         WHERE status = 'pending' AND available_at <= now() \
         ORDER BY id ASC \
         LIMIT 1 \
         FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;

    let Some(row) = maybe_row else {
        return Ok(false);
    };

    let pending = PendingOutboxRow {
        id: row.try_get("id")?,
        event_type: row.try_get("event_type")?,
        aggregate_id: row.try_get("aggregate_id")?,
        target_org_id: row.try_get("target_org_id")?,
        target_user_id: row.try_get("target_user_id")?,
        payload: row.try_get("payload")?,
        attempts: row.try_get("attempts")?,
        created_at_ms: row.try_get("created_at_ms")?,
    };

    match resolve_and_publish(&mut tx, &pending, fanout).await {
        Ok(()) => {
            tx.commit().await?;
        }
        Err(err) => {
            // Roll back the row's transaction so its lock releases cleanly, then record the retry
            // in an independent statement without affecting any other row.
            drop(tx);
            record_outbox_retry(pool, &pending, &err).await?;
        }
    }

    Ok(true)
}

/// Resolves the row's recipients, calls `Fanout` for each while the row is still `pending`, then
/// marks the row `published`. The caller commits afterwards: a failure or a crash between Fanout
/// and the commit leaves the row `pending`, so the event is re-sent (at least once), never lost.
async fn resolve_and_publish(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pending: &PendingOutboxRow,
    fanout: &dyn Fanout,
) -> Result<(), MessageError> {
    let occurred_at = system_time_from_epoch_ms(pending.created_at_ms);
    let recipients = resolve_recipients(tx, pending).await?;

    let mut deliveries = Vec::with_capacity(recipients.len());
    for (org_id, user_id) in recipients {
        let data = if pending.event_type == "conversation.created" {
            let conv = fetch_conversation(&mut **tx, pending.aggregate_id, org_id, user_id)
                .await?
                .ok_or_else(|| {
                    MessageError::Internal(format!(
                        "conversation {} missing for recipient {org_id}/{user_id}",
                        pending.aggregate_id
                    ))
                })?;
            serde_json::to_value(ConversationCreatedData { conversation: conv }).map_err(|err| {
                MessageError::Internal(format!("serialize conversation.created: {err}"))
            })?
        } else {
            pending.payload.clone()
        };

        deliveries.push((
            org_id,
            user_id,
            RealtimeEvent {
                id: pending.id,
                event_type: pending.event_type.clone(),
                occurred_at,
                tenant_id: org_id,
                data,
            },
        ));
    }

    for (org_id, user_id, event) in deliveries {
        fanout.publish_to_user(org_id, user_id, event);
    }

    sqlx::query(
        "UPDATE outbox_events \
         SET status = 'published', published_at = now(), updated_at = now() \
         WHERE id = $1",
    )
    .bind(pending.id)
    .execute(&mut **tx)
    .await?;

    Ok(())
}

async fn resolve_recipients(
    conn: &mut PgConnection,
    pending: &PendingOutboxRow,
) -> Result<Vec<(Uuid, Uuid)>, MessageError> {
    if let (Some(org_id), Some(user_id)) = (pending.target_org_id, pending.target_user_id) {
        return Ok(vec![(org_id, user_id)]);
    }

    // Active roster members who also hold a direct `member` tuple in their own org.
    // Guests never match a userset tuple; `subject_relation IS NULL` enforces direct membership.
    let rows = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT cm.org_id, cm.user_id \
         FROM conversation_members cm \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE cm.conversation_id = $1 \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active' \
           AND EXISTS ( \
               SELECT 1 FROM permission_tuples pt \
               WHERE pt.org_id = cm.org_id \
                 AND pt.object_type = 'conversation' \
                 AND pt.object_id = cm.conversation_id \
                 AND pt.relation = 'member' \
                 AND pt.subject_type = CASE WHEN om.role = 'guest' THEN 'guest' ELSE 'user' END \
                 AND pt.subject_id = cm.user_id \
                 AND pt.subject_relation IS NULL \
           ) \
         ORDER BY cm.org_id ASC, cm.user_id ASC",
    )
    .bind(pending.aggregate_id)
    .fetch_all(&mut *conn)
    .await?;

    Ok(rows)
}

async fn record_outbox_retry(
    pool: &PgPool,
    pending: &PendingOutboxRow,
    err: &MessageError,
) -> Result<(), MessageError> {
    let next_attempts = pending.attempts.saturating_add(1);
    let backoff_secs = retry_backoff_secs(pending.attempts);

    if next_attempts >= MAX_OUTBOX_ATTEMPTS {
        tracing::error!(
            outbox_id = %pending.id,
            event_type = %pending.event_type,
            attempts = next_attempts,
            error = %err,
            "outbox event permanently failed"
        );
        sqlx::query(
            "UPDATE outbox_events \
             SET attempts = $2, status = 'failed', updated_at = now() \
             WHERE id = $1",
        )
        .bind(pending.id)
        .bind(next_attempts)
        .execute(pool)
        .await?;
    } else {
        tracing::warn!(
            outbox_id = %pending.id,
            event_type = %pending.event_type,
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
        .bind(pending.id)
        .bind(next_attempts)
        .bind(backoff_secs)
        .execute(pool)
        .await?;
    }

    Ok(())
}

pub(crate) fn conversation_created_payload(conversation_id: Uuid) -> Value {
    json!({ "conversationId": conversation_id.hyphenated().to_string() })
}

fn retry_backoff_secs(attempts: i32) -> i64 {
    let exp = u32::try_from(attempts.max(0)).unwrap_or(6).min(6);
    1_i64
        .checked_shl(exp)
        .unwrap_or(MAX_BACKOFF_SECS)
        .min(MAX_BACKOFF_SECS)
}

fn system_time_from_epoch_ms(epoch_ms: i64) -> SystemTime {
    let millis = u64::try_from(epoch_ms).unwrap_or(0);
    UNIX_EPOCH + Duration::from_millis(millis)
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
