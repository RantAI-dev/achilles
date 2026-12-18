//! Explicit project Finance grants backed only by `project_budget_access`.
use super::{project_access, user_can_read_project};
use crate::{Caller, Page, PageQuery, Result, begin, db, denied, invalid, missing};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFinanceAccess {
    pub project_id: String,
    pub user_id: String,
    pub access: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpsertFinanceAccess {
    pub access: String,
}

fn access_value(can_manage: bool) -> &'static str {
    if can_manage { "manage" } else { "read" }
}

fn parse_access(raw: &str) -> Result<bool> {
    match raw {
        "read" => Ok(false),
        "manage" => Ok(true),
        _ => Err(invalid("/access")),
    }
}

/// Finance grant administration requires an org owner/admin who can also read the project.
async fn require_finance_admin(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    project_id: Uuid,
) -> Result<()> {
    let _ = project_access(conn, caller, project_id).await?;
    if caller.is_guest() || !caller.is_org_admin() {
        return Err(denied());
    }
    Ok(())
}

pub async fn list_finance_access(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectFinanceAccess>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    require_finance_admin(&mut tx, caller, project_id).await?;
    let rows: Vec<(String, String, bool)> = sqlx::query_as(
        "SELECT project_id::text, user_id::text, can_manage
         FROM project_budget_access
         WHERE org_id = $1 AND project_id = $2 AND user_id > $3
         ORDER BY user_id ASC LIMIT $4",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    let grants = rows
        .into_iter()
        .map(|(project_id, user_id, can_manage)| ProjectFinanceAccess {
            project_id,
            user_id,
            access: access_value(can_manage).to_owned(),
        })
        .collect();
    Ok(Page::new(grants, limit, |grant| grant.user_id.clone()))
}

pub async fn upsert_finance_access(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    user_id: Uuid,
    input: UpsertFinanceAccess,
) -> Result<ProjectFinanceAccess> {
    let mut tx = begin(pool, caller, true).await?;
    require_finance_admin(&mut tx, caller, project_id).await?;
    if caller.user_id == user_id {
        return Err(denied());
    }
    let can_manage = parse_access(&input.access)?;
    let eligible = achilles_contacts::find_membership(&mut *tx, caller.org_id, user_id)
        .await?
        .is_some_and(|membership| membership.can_manage_people());
    if !eligible || !user_can_read_project(&mut tx, caller.org_id, user_id, project_id).await? {
        return Err(invalid("userId"));
    }
    sqlx::query(
        "INSERT INTO project_budget_access(id, org_id, project_id, user_id, can_manage)
         VALUES($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, project_id, user_id)
         DO UPDATE SET can_manage = EXCLUDED.can_manage, updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(user_id)
    .bind(can_manage)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let access = access_value(can_manage);
    caller
        .audit(
            &mut tx,
            "work.project_finance_access_granted",
            "project",
            project_id,
            serde_json::json!({ "userId": user_id, "access": access }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(ProjectFinanceAccess {
        project_id: project_id.to_string(),
        user_id: user_id.to_string(),
        access: access.to_owned(),
    })
}

pub async fn revoke_finance_access(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    user_id: Uuid,
) -> Result<()> {
    let mut tx = begin(pool, caller, true).await?;
    require_finance_admin(&mut tx, caller, project_id).await?;
    let removed = sqlx::query(
        "DELETE FROM project_budget_access
         WHERE org_id = $1 AND project_id = $2 AND user_id = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if removed.rows_affected() == 0 {
        return Err(missing());
    }
    caller
        .audit(
            &mut tx,
            "work.project_finance_access_revoked",
            "project",
            project_id,
            serde_json::json!({ "userId": user_id }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(())
}
