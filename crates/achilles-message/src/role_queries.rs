//! Roster reads and writes for group roles: the roster rows with their eligibility inputs, the role
//! update, and the roster lock that serializes role writes on one channel.

use sqlx::{PgConnection, Row, postgres::PgRow};
use uuid::Uuid;

use crate::error::MessageError;
use crate::roles::{GroupRole, RosterEntry};

/// Roster rows of a conversation in joined order (`created_at`, then `id`). `only_user` narrows the
/// result to one row.
pub(crate) async fn fetch_roster(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    only_user: Option<Uuid>,
) -> Result<Vec<RosterEntry>, MessageError> {
    let rows = sqlx::query(
        "SELECT cm.user_id, cm.org_id, cm.role, \
                COALESCE(cm.org_id = c.org_id, false) AS is_internal, \
                COALESCE(om.role = 'guest', true) AS is_guest, \
                COALESCE(om.deactivated_at IS NULL, false) AS org_active, \
                COALESCE(u.status = 'active', false) AS user_active \
         FROM conversation_members cm \
         JOIN conversations c ON c.id = cm.conversation_id \
         LEFT JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         LEFT JOIN users u ON u.id = cm.user_id \
         WHERE cm.conversation_id = $1 \
           AND ($2::uuid IS NULL OR cm.user_id = $2) \
         ORDER BY cm.created_at ASC, cm.id ASC",
    )
    .bind(conversation_id)
    .bind(only_user)
    .fetch_all(&mut *conn)
    .await?;

    rows.iter().map(parse_roster_row).collect()
}

/// The one roster row of `user_id` in a conversation, or `None` when the user is not on it.
pub(crate) async fn fetch_roster_entry(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    user_id: Uuid,
) -> Result<Option<RosterEntry>, MessageError> {
    Ok(fetch_roster(conn, conversation_id, Some(user_id))
        .await?
        .into_iter()
        .next())
}

/// The roster row of `user_id`, read after locking that user's `org_members` and `users` rows FOR
/// SHARE. A deactivation updates the `org_members` row, so it either commits first and this read sees
/// it, or it waits for this transaction and its hand-over then sees the role written here.
pub(crate) async fn fetch_roster_entry_locked(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    user_id: Uuid,
) -> Result<Option<RosterEntry>, MessageError> {
    sqlx::query(
        "SELECT 1 FROM conversation_members cm \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE cm.conversation_id = $1 AND cm.user_id = $2 \
         FOR SHARE OF om, u",
    )
    .bind(conversation_id)
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    fetch_roster_entry(conn, conversation_id, user_id).await
}

/// Locks every roster row of a conversation in id order. Role writes take this lock first, so two
/// role writes on one channel run one after the other.
pub(crate) async fn lock_roster(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<(), MessageError> {
    sqlx::query(
        "SELECT 1 FROM conversation_members \
         WHERE conversation_id = $1 \
         ORDER BY id \
         FOR UPDATE",
    )
    .bind(conversation_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Sets the role of one roster row. The caller keeps the one-owner rule: demote before promote.
pub(crate) async fn set_role(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    user_id: Uuid,
    role: GroupRole,
) -> Result<(), MessageError> {
    let updated = sqlx::query(
        "UPDATE conversation_members \
         SET role = $3, updated_at = now() \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(user_id)
    .bind(role.as_str())
    .execute(&mut *conn)
    .await?
    .rows_affected();
    // Callers hold the roster lock and have just read this row, so a miss is a broken invariant.
    if updated != 1 {
        return Err(MessageError::Internal(format!(
            "role update matched {updated} roster rows"
        )));
    }
    Ok(())
}

/// Reads the role column of a roster row.
pub(crate) fn parse_role_column(row: &PgRow) -> Result<GroupRole, MessageError> {
    let raw: String = row.try_get("role")?;
    GroupRole::parse(&raw)
        .ok_or_else(|| MessageError::Internal(format!("unknown group role: {raw}")))
}

fn parse_roster_row(row: &PgRow) -> Result<RosterEntry, MessageError> {
    Ok(RosterEntry {
        user_id: row.try_get("user_id")?,
        org_id: row.try_get("org_id")?,
        role: parse_role_column(row)?,
        is_internal: row.try_get("is_internal")?,
        is_guest: row.try_get("is_guest")?,
        org_active: row.try_get("org_active")?,
        user_active: row.try_get("user_active")?,
    })
}
