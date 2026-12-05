//! Chat implementation of [`achilles_auth::MembershipHook`] for org member deactivation and
//! reactivation events.

use std::sync::Arc;

use achilles_auth::{BoxFuture, MembershipHook, MembershipHookError};
use serde::Serialize;
use sqlx::PgConnection;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::ownership::hand_over_owned_channels;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MemberUpdatedPayload {
    conversation_id: String,
    user_id: String,
    is_active: bool,
}

/// Emits `conversation.member_updated` outbox rows inside the admin transaction for every
/// conversation where `(org_id, user_id)` holds a roster row. On deactivation it first hands over
/// every channel the user owns.
///
/// Runs without locking `chat_channel_counters`. A hook made with [`Self::with_wake`] wakes the
/// dispatcher once the admin transaction commits; without one, the dispatcher's 1-second poll
/// delivers the rows.
#[derive(Clone, Debug, Default)]
pub struct ChatMembershipHook {
    wake: Option<Arc<Notify>>,
}

impl ChatMembershipHook {
    /// A hook that wakes the dispatcher waiting on `wake` after each committed change.
    #[must_use]
    pub fn with_wake(wake: Arc<Notify>) -> Self {
        Self { wake: Some(wake) }
    }
}

impl MembershipHook for ChatMembershipHook {
    fn committed(&self) {
        if let Some(wake) = &self.wake {
            wake.notify_one();
        }
    }

    fn membership_changed<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        org_id: Uuid,
        user_id: Uuid,
        is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>> {
        Box::pin(async move {
            record_membership_change(tx, org_id, user_id, is_active)
                .await
                .map_err(|err| MembershipHookError(err.to_string()))
        })
    }
}

async fn record_membership_change(
    tx: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    is_active: bool,
) -> Result<(), MessageError> {
    if !is_active {
        hand_over_owned_channels(tx, org_id, user_id).await?;
    }
    record_member_updated(tx, org_id, user_id, is_active).await
}

async fn record_member_updated(
    tx: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    is_active: bool,
) -> Result<(), MessageError> {
    let rows = sqlx::query_as::<_, (Uuid, Option<Uuid>)>(
        "SELECT cm.conversation_id, c.org_id \
         FROM conversation_members cm \
         JOIN conversations c ON c.id = cm.conversation_id \
         WHERE cm.org_id = $1 AND cm.user_id = $2 \
         ORDER BY cm.conversation_id ASC",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_all(&mut *tx)
    .await?;

    let user_id_str = user_id.hyphenated().to_string();
    for (conversation_id, conv_org_id) in rows {
        let payload = serde_json::to_value(MemberUpdatedPayload {
            conversation_id: conversation_id.hyphenated().to_string(),
            user_id: user_id_str.clone(),
            is_active,
        })
        .map_err(|err| MessageError::Internal(format!("serialize member_updated: {err}")))?;

        insert_outbox_event(
            tx,
            NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: conv_org_id,
                event_type: "conversation.member_updated",
                conversation_id,
                target: None,
                payload,
                timestamp_from_send_lock: false,
            },
        )
        .await?;
    }

    Ok(())
}
