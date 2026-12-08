//! `system` messages (docs/chat.md, "W2-1 additions (PR3b)"): one row written in the same transaction
//! as the roster change it reports, then `message.created` for every recipient.

use serde::Serialize;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;
use crate::hydrate::hydrate_one_message;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::queries::fetch_message_by_id;
use crate::types::{Message, SystemInfo, SystemMessageType};

/// A `system` message to write: the roster change it reports, the user who acted, and the users it
/// names. The caller takes the counter lock first (see [`lock_channel_counter`]).
pub(super) struct SystemMessage<'a> {
    pub conversation_id: Uuid,
    pub conv_org_id: Option<Uuid>,
    pub kind: SystemMessageType,
    pub actor_org_id: Uuid,
    pub actor_id: Uuid,
    /// The users the change touched, in the order the payload lists them.
    pub user_ids: &'a [Uuid],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageCreatedPayload<'a> {
    conversation_id: String,
    message: &'a Message,
}

/// Locks the conversation's counter row. Every write to a conversation takes this lock first, so
/// the roster change and its system message commit in the same order as sends (docs/chat.md).
pub(super) async fn lock_channel_counter(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<(), MessageError> {
    let locked = sqlx::query_scalar::<_, i64>(
        "SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1 FOR UPDATE",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?;
    locked.map(|_| ()).ok_or(MessageError::NotFound)
}

/// Writes one `system` message on `conn`, which the caller's transaction owns: the next `seq`, the
/// row, the actor's read cursor (moved only while the actor still has a roster row), the
/// conversation's activity time, and `message.created` for each recipient in their own org.
pub(super) async fn insert_system_message(
    conn: &mut PgConnection,
    input: SystemMessage<'_>,
) -> Result<Message, MessageError> {
    let actor_name = display_name(conn, input.actor_id).await?;
    let target_names = sorted_display_names(conn, input.user_ids).await?;
    let body = system_body(input.kind, &actor_name, &target_names);
    let info = SystemInfo {
        r#type: input.kind,
        actor_id: input.actor_id,
        user_ids: input.user_ids.to_vec(),
        media_kind: None,
        duration_seconds: None,
    };
    write_system_message_in_tx(
        conn,
        input.conv_org_id,
        input.conversation_id,
        input.actor_org_id,
        input.actor_id,
        &body,
        info,
        true,
    )
    .await
}

/// Shared system-message writer used by both roster system messages and call system messages.
/// Call system messages pass `update_actor_read_cursor = false` so `conversation_members` is
/// never touched.
#[allow(
    clippy::too_many_arguments,
    reason = "internal helper sharing all 8 write inputs"
)]
pub(crate) async fn write_system_message_in_tx(
    conn: &mut PgConnection,
    conv_org_id: Option<Uuid>,
    conversation_id: Uuid,
    actor_org_id: Uuid,
    actor_id: Uuid,
    body: &str,
    info: SystemInfo,
    update_actor_read_cursor: bool,
) -> Result<Message, MessageError> {
    let seq = sqlx::query_scalar::<_, i64>(
        "UPDATE chat_channel_counters \
         SET last_seq = last_seq + 1, updated_at = clock_timestamp() \
         WHERE conversation_id = $1 \
         RETURNING last_seq",
    )
    .bind(conversation_id)
    .fetch_one(&mut *conn)
    .await?;

    let message_id = Uuid::now_v7();
    let mut stored_payload = serde_json::to_value(info)
        .map_err(|err| MessageError::Internal(format!("serialize system payload: {err}")))?;
    stored_payload
        .as_object_mut()
        .ok_or_else(|| MessageError::Internal("system payload is not an object".to_owned()))?
        .insert("v".to_owned(), json!(1));

    // A system message has no sender idempotency key. Its client_msg_id is `sys.` plus the message
    // id, which clients cannot send, and 32 zero bytes satisfy ck_messages_request_hash.
    sqlx::query(
        "INSERT INTO messages \
         (id, conversation_id, seq, sender_org_id, sender_id, client_msg_id, request_hash, \
          kind, body, payload, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'system', $8, $9, clock_timestamp(), clock_timestamp())",
    )
    .bind(message_id)
    .bind(conversation_id)
    .bind(seq)
    .bind(actor_org_id)
    .bind(actor_id)
    .bind(format!("sys.{message_id}"))
    .bind(vec![0_u8; 32])
    .bind(body)
    .bind(&stored_payload)
    .execute(&mut *conn)
    .await?;

    if update_actor_read_cursor {
        sqlx::query(
            "UPDATE conversation_members \
             SET last_read_seq = GREATEST(last_read_seq, $4), updated_at = clock_timestamp() \
             WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(conversation_id)
        .bind(actor_org_id)
        .bind(actor_id)
        .bind(seq)
        .execute(&mut *conn)
        .await?;
    }

    sqlx::query(
        "UPDATE conversations \
         SET last_message_at = GREATEST(last_message_at, clock_timestamp()), \
             updated_at = clock_timestamp() \
         WHERE id = $1",
    )
    .bind(conversation_id)
    .execute(&mut *conn)
    .await?;

    let raw = fetch_message_by_id(&mut *conn, conversation_id, message_id, 0)
        .await?
        .ok_or_else(|| MessageError::Internal("inserted system message missing".to_owned()))?;
    let message = hydrate_one_message(conn, raw, 0).await?;

    let event_payload = serde_json::to_value(MessageCreatedPayload {
        conversation_id: conversation_id.hyphenated().to_string(),
        message: &message,
    })
    .map_err(|err| MessageError::Internal(format!("serialize message.created: {err}")))?;
    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conv_org_id,
            event_type: "message.created",
            conversation_id,
            target: None,
            payload: event_payload,
            timestamp_from_send_lock: true,
        },
    )
    .await?;

    Ok(message)
}

pub(crate) async fn display_name(
    conn: &mut PgConnection,
    user_id: Uuid,
) -> Result<String, MessageError> {
    sqlx::query_scalar::<_, String>("SELECT display_name FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or_else(|| MessageError::Internal(format!("user {user_id} has no display name")))
}

/// Display names of `user_ids`, sorted by `lower(display_name)` then by id, the roster's order.
async fn sorted_display_names(
    conn: &mut PgConnection,
    user_ids: &[Uuid],
) -> Result<Vec<String>, MessageError> {
    let names = sqlx::query_scalar::<_, String>(
        "SELECT display_name FROM users \
         WHERE id = ANY($1) \
         ORDER BY lower(display_name), id",
    )
    .bind(user_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(names)
}

/// The body sentence (docs/chat.md): the actor, the verb, then up to three names and "and N others".
/// `member_left` names only the actor, who is the leaver.
pub(super) fn system_body(kind: SystemMessageType, actor: &str, targets: &[String]) -> String {
    match kind {
        SystemMessageType::MemberLeft => format!("{actor} left."),
        SystemMessageType::MembersAdded => format!("{actor} added {}.", name_list(targets)),
        SystemMessageType::MemberRemoved => format!("{actor} removed {}.", name_list(targets)),
        // Call messages are written by `insert_call_system_message`, which builds its own body.
        SystemMessageType::CallEnded
        | SystemMessageType::CallMissed
        | SystemMessageType::CallDeclined => String::new(),
    }
}

/// Two names join with "and". Three join with commas and "and". More than three list the first
/// three, then "and N others" (or "other" for one).
fn name_list(names: &[String]) -> String {
    let shown = names.len().min(3);
    let extra = names.len() - shown;
    if extra > 0 {
        let noun = if extra == 1 { "other" } else { "others" };
        let listed: Vec<&str> = names.iter().take(shown).map(String::as_str).collect();
        return format!("{} and {extra} {noun}", listed.join(", "));
    }
    match names {
        [] => String::new(),
        [only] => only.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

#[cfg(test)]
mod tests {
    use super::{SystemMessageType, name_list, system_body};

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn body_names_one_or_two_users_and_counts_the_rest() {
        assert_eq!(
            system_body(
                SystemMessageType::MembersAdded,
                "Alex Morgan",
                &names(&["Sam Rivera", "Kim Lee"])
            ),
            "Alex Morgan added Sam Rivera and Kim Lee."
        );
        assert_eq!(
            system_body(
                SystemMessageType::MemberRemoved,
                "Alex Morgan",
                &names(&["Sam Rivera"])
            ),
            "Alex Morgan removed Sam Rivera."
        );
        assert_eq!(
            system_body(SystemMessageType::MemberLeft, "Sam Rivera", &[]),
            "Sam Rivera left."
        );
        assert_eq!(
            name_list(&names(&["a", "b", "c", "d", "e"])),
            "a, b, c and 2 others"
        );
        assert_eq!(
            name_list(&names(&["a", "b", "c", "d"])),
            "a, b, c and 1 other"
        );
        assert_eq!(name_list(&names(&["a", "b", "c"])), "a, b and c");
    }
}
