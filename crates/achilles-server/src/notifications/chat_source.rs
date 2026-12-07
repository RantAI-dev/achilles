//! Chat `NotificationSource` implementation (`key = "chat"`).
//!
//! Dispatches the chat outbox events to their per-kind code: DMs, mentions, buzzes and read
//! closures live here, thread replies in `chat_threads.rs`, reactions in `chat_reactions.rs`,
//! attachment previews in `preview.rs`. Visibility is checked via `PermissionService`.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_message::preview::body_preview_or_attachments;
use achilles_message::{ConversationKind, roster};
use achilles_notify::{
    BoxFuture, Draft, NotificationSource, Recipient, SourceAction, SourceError, SourceEvent,
    TargetRef, Viewer,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, Relation, Subject, SubjectType,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::chat_reactions;
use super::chat_threads::{self, ThreadReply};
use super::preview::event_preview;

const CHAT_EVENT_TYPES: &[&str] = &[
    "message.created",
    "message.mentioned",
    "message.buzzed",
    "message.replied",
    "message.quoted",
    "message.reacted",
    "conversation.read",
    "conversation.left",
];

/// Notification source for the chat domain.
pub(crate) struct ChatNotificationSource {
    perm: Arc<dyn PermissionService>,
    pool: PgPool,
}

impl ChatNotificationSource {
    pub(crate) fn new(perm: Arc<dyn PermissionService>, pool: PgPool) -> Self {
        Self { perm, pool }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageCreatedPayload {
    conversation_id: Uuid,
    message: MessageCreatedInner,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageCreatedInner {
    id: Uuid,
    seq: i64,
    sender_id: Uuid,
    body: String,
    #[serde(default)]
    thread_root_id: Option<Uuid>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    attachments: Vec<CreatedAttachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatedAttachment {
    filename: String,
    content_type: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetedMessagePayload {
    conversation_id: Uuid,
    message_id: Uuid,
    sender_id: Uuid,
    recipient_id: Uuid,
    #[serde(default)]
    preview: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationReadPayload {
    conversation_id: Uuid,
    last_read_seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationLeftPayload {
    #[expect(
        dead_code,
        reason = "presence is required by the payload; the recount does not depend on it"
    )]
    conversation_id: Uuid,
}

impl NotificationSource for ChatNotificationSource {
    fn key(&self) -> &'static str {
        "chat"
    }

    fn event_types(&self) -> &'static [&'static str] {
        CHAT_EVENT_TYPES
    }

    fn on_event<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            match event.event_type {
                "message.created" => on_message_created(conn, event).await,
                "message.mentioned" => on_targeted_message(conn, event, "chat_mention").await,
                "message.buzzed" => on_targeted_message(conn, event, "chat_buzz").await,
                "message.replied" => chat_threads::on_message_replied(conn, event).await,
                "message.quoted" => on_message_quoted(conn, event).await,
                "message.reacted" => chat_reactions::on_message_reacted(conn, event).await,
                "conversation.read" => on_conversation_read(event),
                "conversation.left" => on_conversation_left(event),
                _ => Ok(Vec::new()),
            }
        })
    }

    fn visible<'a>(
        &'a self,
        viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move {
            let org = OrgId::new(viewer.org_id).map_err(|e| SourceError::Other(e.to_string()))?;
            let subject_type = if viewer.is_guest {
                SubjectType::Guest
            } else {
                SubjectType::User
            };
            let subject = Subject::new(subject_type, viewer.user_id)
                .map_err(|e| SourceError::Other(e.to_string()))?;
            let relation =
                Relation::new("member").map_err(|e| SourceError::Other(e.to_string()))?;
            let conv_type =
                ObjectType::new("conversation").map_err(|e| SourceError::Other(e.to_string()))?;

            let mut cache: HashMap<Uuid, bool> = HashMap::new();
            let mut out = vec![false; targets.len()];
            // Message targets also need the viewer's own cut to show the message (W2-13).
            let mut message_checks: Vec<(usize, Uuid)> = Vec::new();

            for (index, target) in targets.iter().enumerate() {
                let conv_id = match target.target_type.as_str() {
                    "conversation" => Some(target.id),
                    "message" => target.parent_id,
                    _ => None,
                };
                let Some(conv_id) = conv_id.filter(|id| !id.is_nil()) else {
                    continue;
                };
                let allowed = if let Some(&cached) = cache.get(&conv_id) {
                    cached
                } else {
                    let object = ObjectRef::new(conv_type.clone(), conv_id)
                        .map_err(|e| SourceError::Other(e.to_string()))?;
                    let allowed = self
                        .perm
                        .check(org, &subject, &relation, &object)
                        .await
                        .map_err(|e| SourceError::Other(e.to_string()))?;
                    cache.insert(conv_id, allowed);
                    allowed
                };
                if !allowed {
                    continue;
                }
                if target.target_type == "message" {
                    message_checks.push((index, target.id));
                } else if let Some(slot) = out.get_mut(index) {
                    *slot = true;
                }
            }

            if !message_checks.is_empty() {
                // One query for every message target: visible when the viewer is on the roster and the
                // message is above the viewer's current cut. A message the cut hides renders restricted.
                let ids: Vec<Uuid> = message_checks.iter().map(|(_, id)| *id).collect();
                let rows = sqlx::query_as::<_, (Uuid, bool)>(
                    "SELECT m.id, \
                            COALESCE(cm.user_id IS NOT NULL \
                                AND m.seq > cm.hidden_through_seq \
                                AND m.thread_seq > cm.hidden_through_seq, FALSE) \
                     FROM messages m \
                     LEFT JOIN conversation_members cm \
                       ON cm.conversation_id = m.conversation_id \
                      AND cm.org_id = $2 AND cm.user_id = $3 \
                     WHERE m.id = ANY($1)",
                )
                .bind(&ids)
                .bind(viewer.org_id)
                .bind(viewer.user_id)
                .fetch_all(&self.pool)
                .await
                .map_err(|e| SourceError::Other(e.to_string()))?;
                let shown: HashMap<Uuid, bool> = rows.into_iter().collect();
                for (index, id) in message_checks {
                    // A message row that does not exist is not hidden by a cut: the permission check
                    // above still decides the conversation. A viewer with no roster row gets `false`.
                    if let Some(slot) = out.get_mut(index) {
                        *slot = shown.get(&id).copied().unwrap_or(true);
                    }
                }
            }

            Ok(out)
        })
    }
}

/// Parses an event payload, or names the event as malformed.
pub(super) fn parse_payload<T: DeserializeOwned>(
    event: &SourceEvent<'_>,
) -> Result<T, SourceError> {
    serde_json::from_value(event.payload.clone()).map_err(|err| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: err.to_string(),
    })
}

/// The event's target, once the payload names the same user as its recipient.
pub(super) fn event_recipient(
    event: &SourceEvent<'_>,
    recipient_id: Uuid,
) -> Result<Recipient, SourceError> {
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "targeted event is missing recipient".to_owned(),
    })?;
    if recipient_id != recipient.user_id {
        return Err(SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: "recipientId does not match event target".to_owned(),
        });
    }
    Ok(recipient)
}

pub(super) fn map_message_error(err: achilles_message::MessageError) -> SourceError {
    match err {
        achilles_message::MessageError::Internal(msg) => SourceError::Other(msg),
        other => SourceError::Other(other.to_string()),
    }
}

async fn on_message_created(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
) -> Result<Vec<SourceAction>, SourceError> {
    let Some(payload) = parse_non_system_message_created(event)? else {
        return Ok(Vec::new());
    };

    // A channel's reply notifies through message.replied, not here.
    let kind = roster::conversation_kind(&mut *conn, payload.conversation_id)
        .await
        .map_err(map_message_error)?;
    if !matches!(kind, Some(ConversationKind::Dm | ConversationKind::ExtDm)) {
        return Ok(Vec::new());
    }

    let recipients = roster::active_recipients(&mut *conn, payload.conversation_id)
        .await
        .map_err(map_message_error)?;

    let message = &payload.message;
    let attachments: Vec<(&str, &str)> = message
        .attachments
        .iter()
        .map(|a| (a.filename.as_str(), a.content_type.as_str()))
        .collect();
    let preview = body_preview_or_attachments(&message.body, &attachments);
    let group_key = payload.conversation_id.to_string();

    // Only a retry checks last_read_seq: on the first pass a recipient's own later reply also
    // raises it without a conversation.read, and that must not swallow the incoming message.
    let retry = achilles_notify::is_retry(&mut *conn, event.id)
        .await
        .map_err(|err| SourceError::Other(err.to_string()))?;

    let mut actions = Vec::new();
    for (org_id, user_id) in recipients {
        if user_id == message.sender_id {
            continue;
        }
        if retry && read_covers(&mut *conn, payload.conversation_id, user_id, message.seq).await? {
            continue;
        }
        let recipient = Recipient { org_id, user_id };
        match message.thread_root_id {
            None => actions.push(dm_draft(
                &payload,
                recipient,
                preview.as_deref(),
                &group_key,
            )),
            Some(root_id) => {
                // Mention wins: the same transaction already notifies this person about the reply.
                if chat_threads::mentioned_in_same_tx(&mut *conn, event.id, user_id, message.id)
                    .await?
                {
                    continue;
                }
                let reply = ThreadReply {
                    conversation_id: payload.conversation_id,
                    root_id,
                    sender_id: message.sender_id,
                    seq: message.seq,
                    preview: preview.clone(),
                };
                actions.push(chat_threads::thread_reply_draft(recipient, &reply));
            }
        }
    }

    Ok(actions)
}

/// True when a read already covers `seq`, or when the user is no longer a member. On a retry it
/// must not recreate an unread group that no later conversation.read will close.
pub(super) async fn read_covers(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    user_id: Uuid,
    seq: i64,
) -> Result<bool, SourceError> {
    let last_read_seq: Option<i64> = sqlx::query_scalar(
        "SELECT last_read_seq \
         FROM conversation_members \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(user_id)
    .fetch_optional(conn)
    .await
    .map_err(|err| SourceError::Other(err.to_string()))?;
    // Leave, removal and dissolve delete the member row; the consumer would drop the draft anyway,
    // so a missing row is a skip, not a failure to retry.
    Ok(last_read_seq.is_none_or(|last| last >= seq))
}

fn dm_draft(
    payload: &MessageCreatedPayload,
    recipient: Recipient,
    preview: Option<&str>,
    group_key: &str,
) -> SourceAction {
    SourceAction::Notify(Draft {
        recipient,
        kind: "chat_dm",
        actor_id: Some(payload.message.sender_id),
        target: TargetRef {
            target_type: "conversation".to_owned(),
            id: payload.conversation_id,
            parent_id: None,
        },
        preview: preview.map(str::to_owned),
        group_key: Some(group_key.to_owned()),
        group_seq: Some(payload.message.seq),
        once: false,
    })
}

async fn on_targeted_message(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
    kind: &'static str,
) -> Result<Vec<SourceAction>, SourceError> {
    let payload: TargetedMessagePayload = parse_payload(event)?;
    let recipient = event_recipient(event, payload.recipient_id)?;
    let preview = event_preview(conn, payload.preview.as_deref(), payload.message_id).await?;

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind,
        actor_id: Some(payload.sender_id),
        target: TargetRef {
            target_type: "message".to_owned(),
            id: payload.message_id,
            parent_id: Some(payload.conversation_id),
        },
        preview,
        group_key: None,
        group_seq: None,
        once: false,
    })])
}

/// `message.quoted`: the quoted author gets `chat_quote_reply` about the quoting message. A mention
/// of the same person in the same transaction wins, so the quote makes nothing (docs/notifications.md).
async fn on_message_quoted(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
) -> Result<Vec<SourceAction>, SourceError> {
    let payload: TargetedMessagePayload = parse_payload(event)?;
    let recipient = event_recipient(event, payload.recipient_id)?;
    if chat_threads::targeted_in_same_tx(
        &mut *conn,
        event.id,
        recipient.user_id,
        payload.message_id,
        &["message.mentioned"],
    )
    .await?
    {
        return Ok(Vec::new());
    }
    let preview = event_preview(conn, payload.preview.as_deref(), payload.message_id).await?;

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "chat_quote_reply",
        actor_id: Some(payload.sender_id),
        target: TargetRef {
            target_type: "message".to_owned(),
            id: payload.message_id,
            parent_id: Some(payload.conversation_id),
        },
        preview,
        group_key: None,
        group_seq: None,
        once: false,
    })])
}

fn on_conversation_read(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "conversation.read event is missing target".to_owned(),
    })?;
    let payload: ConversationReadPayload = parse_payload(event)?;
    if payload.last_read_seq < 0 {
        return Err(SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: "lastReadSeq must be non-negative".to_owned(),
        });
    }

    Ok(vec![
        SourceAction::MarkRead {
            recipient,
            kind: "chat_dm",
            group_key: payload.conversation_id.to_string(),
            up_to_seq: payload.last_read_seq,
        },
        SourceAction::MarkReadByParent {
            recipient,
            kind: "chat_thread_reply",
            parent_id: payload.conversation_id,
            up_to_seq: payload.last_read_seq,
        },
    ])
}

fn parse_non_system_message_created(
    event: &SourceEvent<'_>,
) -> Result<Option<MessageCreatedPayload>, SourceError> {
    let payload: MessageCreatedPayload = parse_payload(event)?;
    if payload.message.seq <= 0 {
        return Err(SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: "message.seq must be positive".to_owned(),
        });
    }
    if payload.message.kind.as_deref() == Some("system") {
        return Ok(None);
    }
    Ok(Some(payload))
}

/// The recipient lost sight of the conversation (left, removed or dissolved): recount their badge.
fn on_conversation_left(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "conversation.left event is missing target".to_owned(),
    })?;
    let _: ConversationLeftPayload = parse_payload(event)?;
    Ok(vec![SourceAction::Recount { recipient }])
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn skips_system_messages_and_keeps_user_messages() {
        let conv_id = Uuid::now_v7();
        let msg_id = Uuid::now_v7();
        let sender_id = Uuid::now_v7();

        let sys_payload = json!({
            "conversationId": conv_id,
            "message": {
                "id": msg_id,
                "seq": 1,
                "senderId": sender_id,
                "kind": "system",
                "body": "Missed audio call from Alice."
            }
        });
        let sys_event = SourceEvent {
            id: Uuid::now_v7(),
            event_type: "message.created",
            org_id: None,
            aggregate_type: "conversation",
            aggregate_id: conv_id,
            payload: &sys_payload,
            target: None,
            occurred_at: std::time::SystemTime::UNIX_EPOCH,
        };
        assert!(
            parse_non_system_message_created(&sys_event)
                .unwrap()
                .is_none()
        );

        let user_payload = json!({
            "conversationId": conv_id,
            "message": {
                "id": msg_id,
                "seq": 2,
                "senderId": sender_id,
                "kind": "user",
                "body": "hello"
            }
        });
        let user_event = SourceEvent {
            id: Uuid::now_v7(),
            event_type: "message.created",
            org_id: None,
            aggregate_type: "conversation",
            aggregate_id: conv_id,
            payload: &user_payload,
            target: None,
            occurred_at: std::time::SystemTime::UNIX_EPOCH,
        };
        assert!(
            parse_non_system_message_created(&user_event)
                .unwrap()
                .is_some()
        );
    }
}
