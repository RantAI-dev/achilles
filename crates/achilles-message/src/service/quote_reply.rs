//! The send-time check of a quote target and the `message.quoted` row (W2-17, docs/chat.md).

use serde::Serialize;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::MessageError;
use crate::history_visibility::caller_cut;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::queries::active_direct_members;
use crate::roster;
use crate::types::{ConversationKind, event_preview};
use crate::validation::field_error;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageQuotedPayload {
    conversation_id: String,
    message_id: String,
    sender_id: String,
    recipient_id: String,
    preview: Option<String>,
    quoted_message_id: String,
}

/// A quote target the sender may quote, checked under the conversation's counter lock.
pub(super) struct QuoteTarget {
    pub(super) id: Uuid,
    pub(super) thread_seq: i64,
    pub(super) author_id: Uuid,
    /// The sender's cut when the check ran: the quote is shown to the sender through it.
    pub(super) cut: i64,
}

/// Every refusal of a quote target answers the same, so a caller cannot tell a hidden message from a
/// missing one (decision 3).
fn refused() -> MessageError {
    MessageError::Invalid(vec![field_error(
        "/replyToMessageId",
        "invalid",
        "Quote target must be a message you can see in this conversation.",
    )])
}

/// Checks that `target_id` is a message the sender can see in this conversation, is not a system
/// message, and is in the scope of the send: a top-level send quotes a top-level message, and a
/// reply to `thread_root_id` quotes that root or another reply of it (decision 1).
pub(super) async fn check_quote_target(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    target_id: Uuid,
    thread_root_id: Option<Uuid>,
) -> Result<QuoteTarget, MessageError> {
    let cut = caller_cut(&mut *conn, conversation_id, caller).await?;
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, Uuid, i64)>(
        "SELECT id, thread_root_id, kind, sender_id, thread_seq \
         FROM messages \
         WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3",
    )
    .bind(conversation_id)
    .bind(target_id)
    .bind(cut)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((id, target_root, kind, author_id, thread_seq)) = row else {
        return Err(refused());
    };
    if kind == "system" {
        return Err(refused());
    }
    let in_scope = match thread_root_id {
        None => target_root.is_none(),
        Some(root_id) => id == root_id || target_root == Some(root_id),
    };
    if !in_scope {
        return Err(refused());
    }
    Ok(QuoteTarget {
        id,
        thread_seq,
        author_id,
        cut,
    })
}

/// Writes `message.quoted` for the quoted author: only in a channel, never for the sender, only
/// when the author is an active direct member, and only when the author's cut shows the quoted
/// message. A DM writes nothing, because its `chat_dm` or thread reply already notifies the author
/// (docs/notifications.md).
pub(super) async fn emit_quote_event(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
    conv_org_id: Option<Uuid>,
    quoting_message_id: Uuid,
    body: &str,
    quote: &QuoteTarget,
) -> Result<(), MessageError> {
    if quote.author_id == caller.user_id {
        return Ok(());
    }
    let kind = roster::conversation_kind(&mut *conn, conversation_id).await?;
    if matches!(kind, Some(ConversationKind::Dm | ConversationKind::ExtDm)) {
        return Ok(());
    }
    let active = active_direct_members(&mut *conn, conversation_id).await?;
    let Some((author_org_id, author_user_id)) = active
        .into_iter()
        .find(|(_, user_id)| *user_id == quote.author_id)
    else {
        return Ok(());
    };
    let author_cut: i64 = sqlx::query_scalar(
        "SELECT hidden_through_seq FROM conversation_members \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(quote.author_id)
    .fetch_one(&mut *conn)
    .await?;
    if author_cut >= quote.thread_seq {
        return Ok(());
    }

    let payload = serde_json::to_value(MessageQuotedPayload {
        conversation_id: conversation_id.hyphenated().to_string(),
        message_id: quoting_message_id.hyphenated().to_string(),
        sender_id: caller.user_id.hyphenated().to_string(),
        recipient_id: author_user_id.hyphenated().to_string(),
        preview: event_preview(body),
        quoted_message_id: quote.id.hyphenated().to_string(),
    })
    .map_err(|err| MessageError::Internal(format!("serialize message.quoted: {err}")))?;

    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conv_org_id,
            event_type: "message.quoted",
            conversation_id,
            target: Some((author_org_id, author_user_id)),
            payload,
            timestamp_from_send_lock: true,
        },
    )
    .await
}
