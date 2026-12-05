//! Chat `NotificationSource` implementation (`key = "chat"`).
//!
//! Converts `message.created`, `message.mentioned`, `message.buzzed`, and `conversation.read`
//! outbox events into notification drafts and read-closures, and checks conversation visibility
//! via `PermissionService`.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_message::{ConversationKind, MessageError, roster};
use achilles_notify::{
    BoxFuture, Draft, NotificationSource, Recipient, SourceAction, SourceError, SourceEvent,
    TargetRef, Viewer, trim_preview,
};
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermissionService, Relation, Subject, SubjectType,
};
use serde::Deserialize;
use sqlx::PgConnection;
use uuid::Uuid;

const CHAT_EVENT_TYPES: &[&str] = &[
    "message.created",
    "message.mentioned",
    "message.buzzed",
    "conversation.read",
];

/// Notification source for the chat domain.
pub(crate) struct ChatNotificationSource {
    perm: Arc<dyn PermissionService>,
}

impl ChatNotificationSource {
    pub(crate) fn new(perm: Arc<dyn PermissionService>) -> Self {
        Self { perm }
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
    #[expect(
        dead_code,
        reason = "presence is required by the payload; value unused"
    )]
    id: Uuid,
    seq: i64,
    sender_id: Uuid,
    body: String,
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
                "message.mentioned" => on_targeted_message(event, "chat_mention"),
                "message.buzzed" => on_targeted_message(event, "chat_buzz"),
                "conversation.read" => on_conversation_read(event),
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
            let mut out = Vec::with_capacity(targets.len());

            for target in targets {
                let conv_id = match target.target_type.as_str() {
                    "conversation" => Some(target.id),
                    "message" => target.parent_id,
                    _ => None,
                };
                let Some(conv_id) = conv_id.filter(|id| !id.is_nil()) else {
                    out.push(false);
                    continue;
                };

                if let Some(&cached) = cache.get(&conv_id) {
                    out.push(cached);
                    continue;
                }

                let object = ObjectRef::new(conv_type.clone(), conv_id)
                    .map_err(|e| SourceError::Other(e.to_string()))?;
                let allowed = self
                    .perm
                    .check(org, &subject, &relation, &object)
                    .await
                    .map_err(|e| SourceError::Other(e.to_string()))?;
                cache.insert(conv_id, allowed);
                out.push(allowed);
            }

            Ok(out)
        })
    }
}

async fn on_message_created(
    conn: &mut PgConnection,
    event: &SourceEvent<'_>,
) -> Result<Vec<SourceAction>, SourceError> {
    let payload: MessageCreatedPayload =
        serde_json::from_value(event.payload.clone()).map_err(|err| SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: err.to_string(),
        })?;
    if payload.message.seq <= 0 {
        return Err(SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: "message.seq must be positive".to_owned(),
        });
    }

    let kind = roster::conversation_kind(&mut *conn, payload.conversation_id)
        .await
        .map_err(map_message_error)?;
    if !matches!(kind, Some(ConversationKind::Dm | ConversationKind::ExtDm)) {
        return Ok(Vec::new());
    }

    let recipients = roster::active_recipients(&mut *conn, payload.conversation_id)
        .await
        .map_err(map_message_error)?;

    let preview = trim_preview(&payload.message.body);
    let group_key = payload.conversation_id.to_string();

    // Only a retry checks last_read_seq: on the first pass a recipient's own later reply also
    // raises it without a conversation.read, and that must not swallow the incoming message.
    let retry = achilles_notify::is_retry(&mut *conn, event.id)
        .await
        .map_err(|err| SourceError::Other(err.to_string()))?;

    let mut actions = Vec::new();
    for (org_id, user_id) in recipients {
        if user_id == payload.message.sender_id {
            continue;
        }
        if !retry {
            actions.push(dm_draft(
                &payload,
                org_id,
                user_id,
                preview.as_deref(),
                &group_key,
            ));
            continue;
        }
        // On a retry, a read that already covered this seq must not recreate an unread group
        // that no later conversation.read will close.
        let last_read_seq: i64 = sqlx::query_scalar(
            "SELECT last_read_seq \
             FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2",
        )
        .bind(payload.conversation_id)
        .bind(user_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|err| SourceError::Other(err.to_string()))?;
        if last_read_seq >= payload.message.seq {
            continue;
        }
        actions.push(dm_draft(
            &payload,
            org_id,
            user_id,
            preview.as_deref(),
            &group_key,
        ));
    }

    Ok(actions)
}

fn dm_draft(
    payload: &MessageCreatedPayload,
    org_id: Uuid,
    user_id: Uuid,
    preview: Option<&str>,
    group_key: &str,
) -> SourceAction {
    SourceAction::Notify(Draft {
        recipient: Recipient { org_id, user_id },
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

fn on_targeted_message(
    event: &SourceEvent<'_>,
    kind: &'static str,
) -> Result<Vec<SourceAction>, SourceError> {
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "targeted event is missing recipient".to_owned(),
    })?;
    let payload: TargetedMessagePayload =
        serde_json::from_value(event.payload.clone()).map_err(|err| SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: err.to_string(),
        })?;
    if payload.recipient_id != recipient.user_id {
        return Err(SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: "recipientId does not match event target".to_owned(),
        });
    }

    let preview = payload.preview.as_deref().and_then(trim_preview);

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

fn on_conversation_read(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "conversation.read event is missing target".to_owned(),
    })?;
    let payload: ConversationReadPayload =
        serde_json::from_value(event.payload.clone()).map_err(|err| SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: err.to_string(),
        })?;
    if payload.last_read_seq < 0 {
        return Err(SourceError::Payload {
            event_type: event.event_type.to_owned(),
            reason: "lastReadSeq must be non-negative".to_owned(),
        });
    }

    Ok(vec![SourceAction::MarkRead {
        recipient,
        kind: "chat_dm",
        group_key: payload.conversation_id.to_string(),
        up_to_seq: payload.last_read_seq,
    }])
}

fn map_message_error(err: MessageError) -> SourceError {
    match err {
        MessageError::Internal(msg) => SourceError::Other(msg),
        other => SourceError::Other(other.to_string()),
    }
}
