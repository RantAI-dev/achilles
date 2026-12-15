//! Outbox writer and `meeting` aggregate handler for meeting chat messages.

use std::sync::Arc;

use achilles_db::BoxFuture;
use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxAggregateHandler, OutboxError,
    OutboxRouter, OutboxRouterError, insert_outbox_event,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::types::{MeetingMessage, fetch_message};
use crate::session_access::session_readers;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeetingMessageCreatedData<'a> {
    meeting_id: String,
    message: &'a MeetingMessage,
}

/// Inserts a `meeting.message_created` aggregate outbox row holding ids only, never the body.
///
/// The row id is minted here with `Uuid::now_v7()` so a caller holding the counter lock writes
/// outbox ids in `seq` order.
pub(crate) async fn insert_message_created_event(
    conn: &mut PgConnection,
    org_id: Uuid,
    message: &MeetingMessage,
) -> Result<(), OutboxError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "meeting.message_created".to_owned(),
            aggregate_type: "meeting".to_owned(),
            aggregate_id: message.meeting_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: json!({
                "meetingId": message.meeting_id.hyphenated().to_string(),
                "messageId": message.id.hyphenated().to_string(),
            }),
        },
    )
    .await
}

/// Test-only wrapper for inserting an outbox row for a past session after the meeting has moved
/// on to a later session (live sends insert through `send.rs` directly).
#[doc(hidden)]
pub async fn insert_message_created_event_for_test(
    conn: &mut PgConnection,
    org_id: Uuid,
    message: &MeetingMessage,
) -> Result<(), OutboxError> {
    insert_message_created_event(conn, org_id, message).await
}

/// Routes `meeting` aggregate outbox rows (`meeting.message_created`) to current session readers.
#[derive(Clone, Copy, Debug, Default)]
pub struct MeetingOutboxHandler;

impl OutboxAggregateHandler for MeetingOutboxHandler {
    fn aggregate_type(&self) -> &'static str {
        "meeting"
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move { meeting_deliveries(conn, row).await })
    }
}

/// Adds meetings' `meeting` handler to `router`; `serve.rs` calls it at boot.
pub fn register_outbox_handlers(router: OutboxRouter) -> Result<OutboxRouter, OutboxRouterError> {
    router.register(Arc::new(MeetingOutboxHandler))
}

async fn meeting_deliveries(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    match row.event_type.as_str() {
        "meeting.message_created" => message_created_deliveries(conn, row).await,
        "meeting.recording_ready" => {
            crate::recordings::events::deliver_recording_ready(conn, row).await
        }
        "meeting.recording_deleted" => {
            crate::recordings::events::deliver_recording_deleted(conn, row).await
        }
        _ => Err(OutboxError::Handler(format!(
            "unsupported event type: {}",
            row.event_type
        ))),
    }
}

async fn message_created_deliveries(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let Some(message_id) = row
        .payload
        .get("messageId")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        return Err(OutboxError::Handler(format!(
            "invalid payload for event type: {}",
            row.event_type
        )));
    };

    let Some(message) = fetch_message(conn, message_id).await? else {
        return Ok(Vec::new());
    };
    if message.meeting_id != row.aggregate_id {
        return Err(OutboxError::Handler(format!(
            "meeting mismatch for event type: {}",
            row.event_type
        )));
    }

    let readers = session_readers(conn, message.meeting_id, message.session_number).await?;
    if readers.is_empty() {
        return Ok(Vec::new());
    }

    let data = serde_json::to_value(MeetingMessageCreatedData {
        meeting_id: message.meeting_id.hyphenated().to_string(),
        message: &message,
    })
    .map_err(|_| OutboxError::Handler(format!("serialize failed for {}", row.event_type)))?;

    Ok(readers
        .into_iter()
        .map(|(org_id, user_id)| Delivery {
            org_id,
            user_id,
            data: data.clone(),
        })
        .collect())
}
