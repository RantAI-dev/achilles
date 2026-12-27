//! Object access is evaluated before returning counts, relationship metadata or errors.
use crate::{Caller, Result, conflict, db, denied, missing};
use sqlx::PgConnection;
use uuid::Uuid;

pub async fn active(conn: &mut PgConnection, org: Uuid, user: Uuid) -> Result<bool> {
    Ok(achilles_contacts::find_membership(conn, org, user)
        .await?
        .is_some_and(|m| m.status == achilles_contacts::MembershipStatus::Active))
}

// Bind $1 org, $2 user, $3 admin, $4 guest. Project alias p. Private membership is explicit even for admins.
pub const PROJECT_READ: &str = r"(
  ((p.visibility <> 'company') AND (p.lead_id=$2 OR EXISTS(
    SELECT 1 FROM task_project_members m WHERE m.org_id=$1 AND m.project_id=p.id AND m.user_id=$2)))
  OR (p.visibility='company' AND NOT $4)
  OR (p.visibility='team' AND ($3 OR EXISTS(
    SELECT 1 FROM teams t LEFT JOIN team_members tm ON tm.org_id=t.org_id AND tm.team_id=t.id AND tm.user_id=$2
    WHERE t.org_id=$1 AND t.id=p.owner_team_id AND (t.lead_id=$2 OR tm.user_id IS NOT NULL)
  )))
)";

pub const PRODUCT_READ: &str = r"(
  p.owner_id=$2 OR (p.visibility='company' AND NOT $4) OR EXISTS(
    SELECT 1 FROM product_members m WHERE m.org_id=$1 AND m.product_id=p.id AND m.user_id=$2)
)";

pub async fn project(
    conn: &mut PgConnection,
    caller: &Caller,
    id: Uuid,
    manage: bool,
) -> Result<()> {
    let sql = format!(
        "SELECT p.state, p.lead_id=$2 OR $3 OR (p.visibility <> 'private' AND EXISTS(
        SELECT 1 FROM teams WHERE org_id=$1 AND id=p.owner_team_id AND lead_id=$2))
        FROM task_projects p WHERE p.org_id=$1 AND p.id=$5 AND {PROJECT_READ}"
    );
    let (state, manager): (String, bool) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if manage && (caller.is_guest() || !manager) {
        return Err(denied());
    }
    if manage && state != "active" {
        return Err(conflict());
    }
    Ok(())
}

pub async fn product(
    conn: &mut PgConnection,
    caller: &Caller,
    id: Uuid,
    manage: bool,
) -> Result<()> {
    let sql = format!(
        "SELECT p.is_archived,p.owner_id=$2 OR $3 FROM products p WHERE p.org_id=$1 AND p.id=$5 AND {PRODUCT_READ}"
    );
    let (archived, manager): (bool, bool) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if manage && (caller.is_guest() || !manager) {
        return Err(denied());
    }
    if manage && archived {
        return Err(conflict());
    }
    Ok(())
}

#[must_use]
pub fn project_read_for(org: &str, user: &str, is_admin: &str, is_guest: &str) -> String {
    format!(
        "(
  ((p.visibility <> 'company') AND (p.lead_id={user} OR EXISTS(
    SELECT 1 FROM task_project_members m WHERE m.org_id={org} AND m.project_id=p.id AND m.user_id={user})))
  OR (p.visibility='company' AND NOT ({is_guest}))
  OR (p.visibility='team' AND (({is_admin}) OR EXISTS(
    SELECT 1 FROM teams t LEFT JOIN team_members tm ON tm.org_id=t.org_id AND tm.team_id=t.id AND tm.user_id={user}
    WHERE t.org_id={org} AND t.id=p.owner_team_id AND (t.lead_id={user} OR tm.user_id IS NOT NULL)
  )))
)"
    )
}

#[must_use]
pub fn item_read_for(org: &str, user: &str, is_admin: &str, is_guest: &str) -> String {
    let proj = project_read_for(org, user, is_admin, is_guest);
    format!(
        "((w.project_id IS NULL AND (w.assignee_id IS NOT DISTINCT FROM {user} OR w.reporter_id={user} OR ({is_admin})
        OR (NOT ({is_guest}) AND EXISTS(SELECT 1 FROM teams owned WHERE owned.org_id={org} AND owned.id=w.team_id AND owned.lead_id={user}))
        OR (w.team_id IS NULL AND NOT w.team_detached AND w.category='triage' AND NOT ({is_guest})
        AND EXISTS(SELECT 1 FROM teams q WHERE q.org_id={org} AND q.lead_id={user}))))
       OR EXISTS(SELECT 1 FROM task_projects p WHERE p.org_id={org} AND p.id=w.project_id AND {proj}))"
    )
}

#[must_use]
pub fn item_read() -> String {
    item_read_for("$1", "$2", "$3", "$4")
}

/// Access and lifecycle state of one readable work item for `caller`.
pub struct ItemAccess {
    pub is_assigned: bool,
    pub is_archived: bool,
    pub project_state: String,
}

/// Loads access and lifecycle state for `id`, returning `404 not_found` when unreadable.
pub async fn item_access(conn: &mut PgConnection, caller: &Caller, id: Uuid) -> Result<ItemAccess> {
    let sql = format!(
        "SELECT COALESCE(w.assignee_id = $2, false), w.is_archived, COALESCE(p.state,'active')
        FROM tasks w
        LEFT JOIN task_projects p ON p.org_id=w.org_id AND p.id=w.project_id
        WHERE w.org_id=$1 AND w.id=$5 AND {}",
        item_read()
    );
    let (is_assigned, is_archived, project_state): (bool, bool, String) =
        sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(id)
            .fetch_optional(conn)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
    Ok(ItemAccess {
        is_assigned,
        is_archived,
        project_state,
    })
}

pub async fn item(conn: &mut PgConnection, caller: &Caller, id: Uuid, edit: bool) -> Result<()> {
    let state = item_access(conn, caller, id).await?;
    if edit && caller.is_guest() && !state.is_assigned {
        return Err(denied());
    }
    if edit && state.project_state != "active" {
        return Err(conflict());
    }
    Ok(())
}
