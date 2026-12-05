//! Transactional outbox insertion and background dispatcher loop.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::error::MessageError;
use crate::queries::{active_direct_members, fetch_conversation};
use crate::quotes::outbox_view;
use crate::types::{Conversation, Message, QuotedMessage};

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
    // An event about one message carries that message's thread_seq, so the dispatcher can drop the
    // recipients whose cut hides it (W2-13). Message events name it in their payload. The quoted
    // message's thread_seq comes the same way, through the quoting message's reply_to (W2-17).
    let message_id = event_message_id(&event.payload);
    let sql = if event.timestamp_from_send_lock {
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, \
          payload, status, attempts, available_at, created_at, updated_at, thread_seq, \
          quoted_thread_seq) \
         VALUES ($1, $2, $3, 'conversation', $4, $5, $6, $7, 'pending', 0, \
                 clock_timestamp(), clock_timestamp(), clock_timestamp(), \
                 (SELECT thread_seq FROM messages WHERE id = $8 AND conversation_id = $4), \
                 (SELECT q.thread_seq FROM messages m \
                  JOIN messages q ON q.conversation_id = m.conversation_id AND q.id = m.reply_to_message_id \
                  WHERE m.id = $8 AND m.conversation_id = $4))"
    } else {
        "INSERT INTO outbox_events \
         (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, \
          payload, status, attempts, available_at, created_at, updated_at, thread_seq, \
          quoted_thread_seq) \
         VALUES ($1, $2, $3, 'conversation', $4, $5, $6, $7, 'pending', 0, now(), now(), now(), \
                 (SELECT thread_seq FROM messages WHERE id = $8 AND conversation_id = $4), \
                 (SELECT q.thread_seq FROM messages m \
                  JOIN messages q ON q.conversation_id = m.conversation_id AND q.id = m.reply_to_message_id \
                  WHERE m.id = $8 AND m.conversation_id = $4))"
    };

    sqlx::query(sql)
        .bind(event.id)
        .bind(event.org_id)
        .bind(event.event_type)
        .bind(event.conversation_id)
        .bind(target_org_id)
        .bind(target_user_id)
        .bind(event.payload)
        .bind(message_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Runs the background outbox dispatcher until `shutdown` becomes `true`.
///
/// Wakes on `notify` or every 1 second, draining batches of up to 100 rows per wake while
/// pending rows remain. Each claimed row also wakes `claimed`, which the notification consumer
/// waits on: a row the dispatcher can claim is committed, so the consumer can read it too.
pub async fn run_dispatcher(
    pool: PgPool,
    notify: Arc<Notify>,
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
            match process_one_outbox_row(&pool, fanout.as_ref()).await {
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
    /// The seq of the message's thread root, for an event about one message (W2-13).
    thread_seq: Option<i64>,
    /// The `thread_seq` of the message this one quotes (W2-17), for `message.created` and
    /// `message.updated`.
    quoted_thread_seq: Option<i64>,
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
                thread_seq, quoted_thread_seq, \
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
        thread_seq: row.try_get("thread_seq")?,
        quoted_thread_seq: row.try_get("quoted_thread_seq")?,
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
    let quote_hidden = quote_hidden_recipients(tx, pending).await?;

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
        } else if quote_hidden.contains(&(org_id, user_id)) {
            with_unavailable_quote(&pending.payload)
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
    let recipients =
        if let (Some(org_id), Some(user_id)) = (pending.target_org_id, pending.target_user_id) {
            vec![(org_id, user_id)]
        } else {
            active_direct_members(conn, pending.aggregate_id).await?
        };

    // An event about one message reaches only the members whose cut shows it (W2-13). The check
    // reads each recipient's current roster row, so a cut set after publish still applies.
    let Some(thread_seq) = pending.thread_seq else {
        return Ok(recipients);
    };
    let hidden: std::collections::HashSet<(Uuid, Uuid)> = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT org_id, user_id FROM conversation_members \
         WHERE conversation_id = $1 AND hidden_through_seq >= $2",
    )
    .bind(pending.aggregate_id)
    .bind(thread_seq)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .collect();
    Ok(recipients
        .into_iter()
        .filter(|recipient| !hidden.contains(recipient))
        .collect())
}

/// The recipients whose cut hides the message this row quotes. Only `message.created` and
/// `message.updated` carry a quote, so no other row pays for the query (W2-17).
async fn quote_hidden_recipients(
    conn: &mut PgConnection,
    pending: &PendingOutboxRow,
) -> Result<std::collections::HashSet<(Uuid, Uuid)>, MessageError> {
    let carries_quote = matches!(
        pending.event_type.as_str(),
        "message.created" | "message.updated"
    );
    let Some(quoted_seq) = pending.quoted_thread_seq.filter(|_| carries_quote) else {
        return Ok(std::collections::HashSet::new());
    };
    let hidden = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT org_id, user_id FROM conversation_members \
         WHERE conversation_id = $1 AND hidden_through_seq >= $2",
    )
    .bind(pending.aggregate_id)
    .bind(quoted_seq)
    .fetch_all(&mut *conn)
    .await?;
    Ok(hidden.into_iter().collect())
}

/// The payload with its quote replaced by the unavailable summary, for a recipient who cannot see
/// the quoted message (W2-17).
fn with_unavailable_quote(payload: &Value) -> Value {
    let mut data = payload.clone();
    if let Some(message) = data.get_mut("message").and_then(Value::as_object_mut) {
        let unavailable = serde_json::to_value(QuotedMessage::unavailable()).unwrap_or(Value::Null);
        message.insert("quotedMessage".to_owned(), unavailable);
    }
    data
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageUpdatedPayload<'a> {
    conversation_id: String,
    message: &'a Message,
}

pub(crate) async fn insert_message_updated_event(
    conn: &mut PgConnection,
    conv_org_id: Option<Uuid>,
    conversation_id: Uuid,
    message: &Message,
    timestamp_from_send_lock: bool,
) -> Result<(), MessageError> {
    // The payload carries the quote for a reader with no cut; the dispatcher narrows it per recipient.
    let view = outbox_view(conn, message).await?;
    let payload = serde_json::to_value(MessageUpdatedPayload {
        conversation_id: conversation_id.hyphenated().to_string(),
        message: &view,
    })
    .map_err(|err| MessageError::Internal(format!("serialize message.updated: {err}")))?;

    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conv_org_id,
            event_type: "message.updated",
            conversation_id,
            target: None,
            payload,
            timestamp_from_send_lock,
        },
    )
    .await
}

/// The message an event is about: `message.id` for `message.created` and `message.updated`, or
/// `messageId` for the targeted message events. `None` for events about no single message.
fn event_message_id(payload: &Value) -> Option<Uuid> {
    let raw = payload
        .get("message")
        .and_then(|m| m.get("id"))
        .or_else(|| payload.get("messageId"))?;
    raw.as_str().and_then(|s| Uuid::parse_str(s).ok())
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
