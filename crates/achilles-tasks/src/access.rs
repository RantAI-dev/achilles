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
pub fn item_read() -> String {
    format!("((w.project_id IS NULL AND (w.assignee_id=$2 OR w.reporter_id=$2 OR $3
        OR (NOT $4 AND EXISTS(SELECT 1 FROM teams owned WHERE owned.org_id=$1 AND owned.id=w.team_id AND owned.lead_id=$2))
        OR (w.team_id IS NULL AND NOT w.team_detached AND w.category='triage' AND NOT $4
        AND EXISTS(SELECT 1 FROM teams q WHERE q.org_id=$1 AND q.lead_id=$2))))
       OR EXISTS(SELECT 1 FROM task_projects p WHERE p.org_id=$1 AND p.id=w.project_id AND {PROJECT_READ}))")
}

pub async fn item(conn: &mut PgConnection, caller: &Caller, id: Uuid, edit: bool) -> Result<()> {
    let sql = format!(
        "SELECT w.assignee_id=$2, COALESCE(p.state,'active') FROM tasks w
        LEFT JOIN task_projects p ON p.org_id=w.org_id AND p.id=w.project_id
        WHERE w.org_id=$1 AND w.id=$5 AND {}",
        item_read()
    );
    let (assigned, state): (bool, String) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if edit && caller.is_guest() && !assigned {
        return Err(denied());
    }
    if edit && state != "active" {
        return Err(conflict());
    }
    Ok(())
}
