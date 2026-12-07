//! Archive and dissolve state of a group chat (W2-10, W2-11): the refusal every content writer shares,
//! the eligible-member rule behind the orphaned state, and the automatic archive when the last member
//! leaves. Routes live in `service/archive.rs`, `service/dissolve.rs` and `service/admin_chats.rs`.

use achilles_audit::{Actor, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;

/// Refuses a write to a conversation that is archived or dissolved (docs/chat.md, "W2-10 additions"
/// and "W2-11 additions"). A dissolved group answers `NotFound` before `ConversationArchived`, since
/// it no longer exists for its former members.
///
/// Every writer that changes content calls this inside its transaction, after the locks it already
/// takes. The `FOR SHARE` read waits for a concurrent archive, unarchive, dissolve or restore that
/// holds the conversation row, and a missing row is `NotFound`.
pub(crate) async fn ensure_writable(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<(), MessageError> {
    let (archived, dissolved) = sqlx::query_as::<_, (bool, bool)>(
        "SELECT archived_at IS NOT NULL, dissolved_at IS NOT NULL \
         FROM conversations WHERE id = $1 FOR SHARE",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MessageError::NotFound)?;
    if dissolved {
        Err(MessageError::NotFound)
    } else if archived {
        Err(MessageError::ConversationArchived)
    } else {
        Ok(())
    }
}

/// The eligible-member rule as one SQL `EXISTS` over the conversation named by `conversation_id_sql`
/// (a bind parameter or a column). Eligible means the row's org is the channel's org, the member's
/// org role is not `guest`, the org membership is not deactivated, and the account is `active`. This is
/// the SQL form of [`crate::roles::RosterEntry::is_eligible`].
///
/// Both the unarchive check and the admin list's orphaned filter build from this one fragment, so the
/// two rules cannot drift. It is a plain read and takes no lock, so it can run while the caller holds
/// the roster without waiting on a deactivation that holds an org membership row.
pub(crate) fn eligible_member_exists_sql(conversation_id_sql: &str) -> String {
    format!(
        "EXISTS ( \
            SELECT 1 \
            FROM conversation_members cm \
            JOIN conversations ec ON ec.id = cm.conversation_id \
            JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
            JOIN users u ON u.id = cm.user_id \
            WHERE cm.conversation_id = {conversation_id_sql} \
              AND cm.org_id = ec.org_id \
              AND om.role <> 'guest' \
              AND om.deactivated_at IS NULL \
              AND u.status = 'active' \
        )"
    )
}

/// Whether `conversation_id` has at least one eligible roster member (see [`eligible_member_exists_sql`]).
pub(crate) async fn has_eligible_member(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<bool, MessageError> {
    let sql = format!("SELECT {}", eligible_member_exists_sql("$1"));
    Ok(sqlx::query_scalar::<_, bool>(sqlx::AssertSqlSafe(sql))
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
) -> Result<bool, MessageError> {
    let remaining = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1)",
    )
    .bind(conversation_id)
    .fetch_one(&mut *conn)
    .await?;
    if remaining {
        return Ok(false);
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
        return Ok(false);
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
    Ok(true)
}
