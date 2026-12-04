//! Archive state of a group chat (W2-10): the refusal every content writer shares, the orphaned
//! rule, and the automatic archive when the last member leaves. Routes live in `service/archive.rs`.

use achilles_audit::{Actor, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;

/// Refuses with [`MessageError::ConversationArchived`] when the conversation is archived.
///
/// Every writer that changes content calls this inside its transaction, after the locks it already
/// takes (docs/chat.md, "W2-10 additions"). The `FOR SHARE` read waits for a concurrent archive or
/// unarchive that holds the conversation row, and a missing row is `NotFound`.
pub(crate) async fn ensure_not_archived(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<(), MessageError> {
    let archived = sqlx::query_scalar::<_, bool>(
        "SELECT archived_at IS NOT NULL FROM conversations WHERE id = $1 FOR SHARE",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MessageError::NotFound)?;
    if archived {
        Err(MessageError::ConversationArchived)
    } else {
        Ok(())
    }
}

/// The orphaned rule: whether the roster holds at least one eligible member. Eligible means the
/// row's org is the channel's org, the member's org role is not `guest`, the org membership is not
/// deactivated, and the account is `active`. This is the SQL form of [`crate::roles::RosterEntry::is_eligible`].
///
/// A plain read: it takes no lock, so unarchive can call it while holding the roster without
/// waiting on a deactivation that holds an org membership row.
pub(crate) const ELIGIBLE_MEMBER_EXISTS_SQL: &str = "\
    SELECT EXISTS ( \
        SELECT 1 \
        FROM conversation_members cm \
        JOIN conversations c ON c.id = cm.conversation_id \
        JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
        JOIN users u ON u.id = cm.user_id \
        WHERE cm.conversation_id = $1 \
          AND cm.org_id = c.org_id \
          AND om.role <> 'guest' \
          AND om.deactivated_at IS NULL \
          AND u.status = 'active' \
    )";

/// Whether `conversation_id` has at least one eligible roster member (see [`ELIGIBLE_MEMBER_EXISTS_SQL`]).
pub(crate) async fn has_eligible_member(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<bool, MessageError> {
    Ok(sqlx::query_scalar::<_, bool>(ELIGIBLE_MEMBER_EXISTS_SQL)
        .bind(conversation_id)
        .fetch_one(&mut *conn)
        .await?)
}

/// Archives the conversation as the system when its roster has no row left and it is not already
/// archived. Runs in the leave transaction, which holds the counter row and the roster. Writes the
/// `conversation.archived` audit with the system actor; the event is not sent, since nobody is left
/// to receive it. A group archived by hand keeps its `archived_by`.
pub(crate) async fn archive_when_roster_empty(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    conversation_org_id: Option<Uuid>,
    departed_user_id: Uuid,
    request_id: Option<RequestId>,
) -> Result<(), MessageError> {
    let remaining = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1)",
    )
    .bind(conversation_id)
    .fetch_one(&mut *conn)
    .await?;
    if remaining {
        return Ok(());
    }

    let archived_now = sqlx::query_scalar::<_, i32>(
        "UPDATE conversations \
         SET archived_at = clock_timestamp(), archived_by = NULL, updated_at = clock_timestamp() \
         WHERE id = $1 AND archived_at IS NULL \
         RETURNING 1",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?;
    if archived_now.is_none() {
        return Ok(());
    }

    let org_id = conversation_org_id
        .ok_or_else(|| MessageError::Internal("channel without an org id".to_owned()))?;
    achilles_audit::record(
        conn,
        &AuditEvent {
            org_id: Some(org_id),
            actor: Actor::system(),
            request_id,
            action: "conversation.archived".to_owned(),
            object_type: Some("conversation".to_owned()),
            object_id: Some(conversation_id),
            outcome: Outcome::Succeeded,
            metadata: serde_json::json!({
                "conversationId": conversation_id.hyphenated().to_string(),
                "reason": "last_member_left",
                "userId": departed_user_id.hyphenated().to_string(),
            }),
        },
    )
    .await?;
    Ok(())
}
