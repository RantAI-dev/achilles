//! Public conversation roster and kind lookups for notification sources, built on the outbox dispatcher's own queries.

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::MessageError;
use crate::types::ConversationKind;

/// Returns `(org_id, user_id)` pairs of active roster members who hold a direct `member` tuple
/// on `conversation_id` in their own org: the same set the outbox dispatcher sends frames to.
pub async fn active_recipients(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<Vec<(Uuid, Uuid)>, MessageError> {
    crate::queries::active_direct_members(conn, conversation_id).await
}

/// Returns the [`ConversationKind`] of `conversation_id`, or `None` if it does not exist.
pub async fn conversation_kind(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<Option<ConversationKind>, MessageError> {
    let row = sqlx::query("SELECT kind FROM conversations WHERE id = $1")
        .bind(conversation_id)
        .fetch_optional(&mut *conn)
        .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    let kind_raw: String = row.try_get("kind")?;
    let kind = ConversationKind::parse(&kind_raw)
        .ok_or_else(|| MessageError::Internal(format!("unknown conversation kind: {kind_raw}")))?;
    Ok(Some(kind))
}
