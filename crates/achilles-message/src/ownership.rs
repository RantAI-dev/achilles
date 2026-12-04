//! Owner handover on a channel: the audit row and outbox event of `conversation.owner_transferred`,
//! shared by the transfer, leave and deactivation paths, and the automatic hand-over when an owner's
//! organization membership is deactivated.

use achilles_audit::{Actor, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
use serde::Serialize;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;
use crate::outbox::{NewOutboxEvent, insert_outbox_event};
use crate::role_queries::{fetch_roster, lock_roster, lockable_member_ids, set_role};
use crate::roles::{GroupRole, pick_successor};

/// Why the channel changed owner. Sent in the audit metadata and the event as `reason`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HandoverReason {
    Manual,
    Left,
    Deactivated,
}

impl HandoverReason {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Left => "left",
            Self::Deactivated => "deactivated",
        }
    }
}

/// One owner change, ready to audit and to announce.
pub(crate) struct OwnerHandover {
    pub conversation_id: Uuid,
    pub conversation_org_id: Option<Uuid>,
    pub from_user_id: Uuid,
    pub to_user_id: Uuid,
    pub reason: HandoverReason,
    /// The org the audit row belongs to: the org of the channel's members.
    pub audit_org_id: Uuid,
    pub actor: Actor,
    pub request_id: Option<RequestId>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnerTransferredPayload {
    conversation_id: String,
    /// `None` when the channel had no owner before, as an assign-owner on an ownerless group.
    from_user_id: Option<String>,
    to_user_id: String,
    reason: &'static str,
}

/// Writes the `conversation.owner_transferred` audit row and its outbox event on `conn`.
pub(crate) async fn record_owner_handover(
    conn: &mut PgConnection,
    handover: OwnerHandover,
) -> Result<(), MessageError> {
    let conversation_id = handover.conversation_id.hyphenated().to_string();
    let from_user_id = handover.from_user_id.hyphenated().to_string();
    let to_user_id = handover.to_user_id.hyphenated().to_string();
    let reason = handover.reason.as_str();

    achilles_audit::record(
        conn,
        &AuditEvent {
            org_id: Some(handover.audit_org_id),
            actor: handover.actor,
            request_id: handover.request_id,
            action: "conversation.owner_transferred".to_owned(),
            object_type: Some("conversation".to_owned()),
            object_id: Some(handover.conversation_id),
            outcome: Outcome::Succeeded,
            metadata: json!({
                "conversationId": conversation_id,
                "fromUserId": from_user_id,
                "toUserId": to_user_id,
                "reason": reason,
            }),
        },
    )
    .await?;

    insert_owner_transferred_event(
        conn,
        handover.conversation_id,
        handover.conversation_org_id,
        Some(handover.from_user_id),
        handover.to_user_id,
        reason,
    )
    .await
}

/// Writes only the `conversation.owner_transferred` outbox event, for a path that writes its own audit
/// row (assign-owner writes `conversation.owner_assigned`). `from_user_id` is `None` when no owner
/// existed before.
pub(crate) async fn insert_owner_transferred_event(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    conversation_org_id: Option<Uuid>,
    from_user_id: Option<Uuid>,
    to_user_id: Uuid,
    reason: &'static str,
) -> Result<(), MessageError> {
    let payload = serde_json::to_value(OwnerTransferredPayload {
        conversation_id: conversation_id.hyphenated().to_string(),
        from_user_id: from_user_id.map(|id| id.hyphenated().to_string()),
        to_user_id: to_user_id.hyphenated().to_string(),
        reason,
    })
    .map_err(|err| MessageError::Internal(format!("serialize owner_transferred: {err}")))?;

    insert_outbox_event(
        conn,
        NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conversation_org_id,
            event_type: "conversation.owner_transferred",
            conversation_id,
            target: None,
            payload,
            timestamp_from_send_lock: false,
        },
    )
    .await
}

/// Runs inside the admin's deactivation transaction. For every channel the deactivated user owns,
/// the user drops to `member` and the next eligible member takes ownership (see
/// [`pick_successor`]). A channel with no eligible member stays without an owner.
pub(crate) async fn hand_over_owned_channels(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<(), MessageError> {
    let owned = sqlx::query_as::<_, (Uuid, Option<Uuid>)>(
        "SELECT cm.conversation_id, c.org_id \
         FROM conversation_members cm \
         JOIN conversations c ON c.id = cm.conversation_id \
         WHERE cm.org_id = $1 AND cm.user_id = $2 AND cm.role = 'owner' \
         ORDER BY cm.conversation_id ASC",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_all(&mut *conn)
    .await?;

    for (conversation_id, conversation_org_id) in owned {
        lock_roster(conn, conversation_id).await?;
        let roster = fetch_roster(conn, conversation_id, None).await?;
        // The list above was read before the lock: a transfer or leave may have moved ownership since.
        let still_owner = roster
            .iter()
            .any(|e| e.org_id == org_id && e.user_id == user_id && e.role == GroupRole::Owner);
        if !still_owner {
            continue;
        }
        set_role(conn, conversation_id, user_id, GroupRole::Member).await?;

        let lockable = lockable_member_ids(conn, conversation_id, user_id).await?;
        // Read eligibility again now that the candidates' rows are share-locked.
        let candidates: Vec<_> = fetch_roster(conn, conversation_id, None)
            .await?
            .into_iter()
            .filter(|entry| lockable.contains(&entry.user_id))
            .collect();
        if let Some(successor) = pick_successor(&candidates, user_id) {
            let to_user_id = successor.user_id;
            set_role(conn, conversation_id, to_user_id, GroupRole::Owner).await?;
            record_owner_handover(
                conn,
                OwnerHandover {
                    conversation_id,
                    conversation_org_id,
                    from_user_id: user_id,
                    to_user_id,
                    reason: HandoverReason::Deactivated,
                    audit_org_id: org_id,
                    actor: Actor::system(),
                    request_id: None,
                },
            )
            .await?;
        }
    }
    Ok(())
}
