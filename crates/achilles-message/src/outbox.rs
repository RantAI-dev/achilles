//! Chat's outbox rows: the insert (with the history-cut and quote columns) and the `conversation`
//! handler the `achilles-db` dispatcher routes them with (W3-0a).

use std::sync::Arc;

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    self, BatchOutcome, ClaimedOutboxRow, Delivery, OutboxAggregateHandler, OutboxError,
    OutboxRouter, OutboxRouterError,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use crate::error::MessageError;
use crate::queries::{active_direct_members, fetch_conversation};
use crate::quotes::outbox_view;
use crate::types::{Conversation, Message, QuotedMessage};

pub use achilles_db::outbox::{Fanout, RealtimeEvent};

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

/// Routes `conversation` outbox rows (W3-0a): every active member, or the row's target, minus the
/// members whose history cut hides the message (W2-13), with the quote narrowed per recipient
/// (W2-17) and `conversation.created` hydrated per recipient.
#[derive(Clone, Copy, Debug, Default)]
pub struct ConversationOutboxHandler;

impl OutboxAggregateHandler for ConversationOutboxHandler {
    fn aggregate_type(&self) -> &'static str {
        "conversation"
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move {
            conversation_deliveries(conn, row)
                .await
                .map_err(|err| OutboxError::Handler(err.to_string()))
        })
    }
}

/// Adds chat's `conversation` handler to `router`; `serve.rs` calls it at boot.
pub fn register_outbox_handlers(router: OutboxRouter) -> Result<OutboxRouter, OutboxRouterError> {
    router.register(Arc::new(ConversationOutboxHandler))
}

/// Runs the `achilles-db` dispatcher with only chat's handler until `shutdown` becomes `true`.
/// Kept for the chat tests; the server builds its router with [`register_outbox_handlers`].
pub async fn run_dispatcher(
    pool: PgPool,
    notify: Arc<Notify>,
    claimed: Arc<Notify>,
    fanout: Arc<dyn Fanout>,
    shutdown: watch::Receiver<bool>,
) {
    match register_outbox_handlers(OutboxRouter::new()) {
        Ok(router) => {
            outbox::run_dispatcher(pool, Arc::new(router), notify, claimed, fanout, shutdown).await;
        }
        Err(err) => tracing::error!(error = %err, "outbox router failed to build"),
    }
}

/// Claims and processes one due pending row with only chat's handler. Returns the batch
/// outcome: `claimed` says a row was taken, `progressed()` says something was recorded for it;
/// they differ for a row whose outcome could not be written.
pub async fn process_one_outbox_row(
    pool: &PgPool,
    fanout: &dyn Fanout,
) -> Result<BatchOutcome, MessageError> {
    let router = register_outbox_handlers(OutboxRouter::new())
        .map_err(|err| MessageError::Internal(err.to_string()))?;
    outbox::process_one_outbox_row(pool, &router, fanout)
        .await
        .map_err(|err| MessageError::Internal(err.to_string()))
}

async fn conversation_deliveries(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, MessageError> {
    let recipients = resolve_recipients(conn, row).await?;
    let quote_hidden = quote_hidden_recipients(conn, row).await?;

    let mut deliveries = Vec::with_capacity(recipients.len());
    for (org_id, user_id) in recipients {
        let data = if row.event_type == "conversation.created" {
            let conv = fetch_conversation(&mut *conn, row.aggregate_id, org_id, user_id)
                .await?
                .ok_or_else(|| {
                    MessageError::Internal(format!(
                        "conversation {} missing for recipient {org_id}/{user_id}",
                        row.aggregate_id
                    ))
                })?;
            serde_json::to_value(ConversationCreatedData { conversation: conv }).map_err(|err| {
                MessageError::Internal(format!("serialize conversation.created: {err}"))
            })?
        } else if quote_hidden.contains(&(org_id, user_id)) {
            with_unavailable_quote(&row.payload)
        } else {
            row.payload.clone()
        };
        deliveries.push(Delivery {
            org_id,
            user_id,
            data,
        });
    }
    Ok(deliveries)
}

async fn resolve_recipients(
    conn: &mut PgConnection,
    pending: &ClaimedOutboxRow,
) -> Result<Vec<(Uuid, Uuid)>, MessageError> {
    let recipients = if let Some(target) = pending.target {
        vec![target]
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
    pending: &ClaimedOutboxRow,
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

pub(crate) fn conversation_created_payload(conversation_id: Uuid) -> Value {
    json!({ "conversationId": conversation_id.hyphenated().to_string() })
}
