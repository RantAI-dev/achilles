//! Who an asset share may name, judged inside the caller's transaction (W4-2b, plan decision 2).
//!
//! These are plain queries, called directly by `achilles-workspace`: there is no port, so no
//! server builder call can leave them unwired. Every answer is scoped to one org.

use achilles_auth::email::normalize;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::ContactsError;

/// A person a share may name: an active member of the org, found by email.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sharee {
    pub user_id: Uuid,
    pub is_guest: bool,
}

/// A user group of the org, as a grant shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupSummary {
    pub id: Uuid,
    pub name: String,
}

/// The active member of `org_id` whose email matches `email` after normalization, or `None`.
///
/// Invited people, deactivated memberships and people in another org all read as `None`, so
/// the caller gives one answer for every reason.
pub async fn resolve_sharee(
    conn: &mut PgConnection,
    org_id: Uuid,
    email: &str,
) -> Result<Option<Sharee>, ContactsError> {
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT om.user_id, om.role = 'guest' \
         FROM user_emails ue \
         JOIN users u ON u.id = ue.user_id \
         JOIN org_members om ON om.user_id = u.id AND om.org_id = $1 \
         WHERE ue.email_normalized = $2 \
           AND u.status = 'active' \
           AND om.deactivated_at IS NULL",
    )
    .bind(org_id)
    .bind(normalize(email))
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(|(user_id, is_guest)| Sharee { user_id, is_guest }))
}

/// The group `group_id` of `org_id`, or `None` when it is absent or in another org.
pub async fn group_summary(
    conn: &mut PgConnection,
    org_id: Uuid,
    group_id: Uuid,
) -> Result<Option<GroupSummary>, ContactsError> {
    let row: Option<(Uuid, String)> =
        sqlx::query_as("SELECT id, name FROM user_groups WHERE org_id = $1 AND id = $2")
            .bind(org_id)
            .bind(group_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(row.map(|(id, name)| GroupSummary { id, name }))
}

/// `(user id, display name, primary email)` for each of `user_ids` that is a member of `org_id`,
/// deactivated or not. An id that matches no member is left out, so the caller shows no name.
pub async fn describe_users(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_ids: &[Uuid],
) -> Result<Vec<(Uuid, String, String)>, ContactsError> {
    let rows: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT u.id, u.display_name, ue.email \
         FROM users u \
         JOIN org_members om ON om.user_id = u.id AND om.org_id = $1 \
         JOIN user_emails ue ON ue.user_id = u.id AND ue.is_primary \
         WHERE u.id = ANY($2)",
    )
    .bind(org_id)
    .bind(user_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows)
}

/// The members of group `group_id` who are active and not guests, ascending by id.
///
/// A guest in a group roster is never returned, so a group grant never reaches a guest.
pub async fn active_group_member_ids(
    conn: &mut PgConnection,
    org_id: Uuid,
    group_id: Uuid,
) -> Result<Vec<Uuid>, ContactsError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT gm.user_id \
         FROM user_group_members gm \
         JOIN org_members om ON om.org_id = gm.org_id AND om.user_id = gm.user_id \
         JOIN users u ON u.id = om.user_id \
         WHERE gm.org_id = $1 \
           AND gm.group_id = $2 \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active' \
           AND om.role <> 'guest' \
         ORDER BY gm.user_id",
    )
    .bind(org_id)
    .bind(group_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ids)
}
