//! Work v7 delivery domain: Requests/decisions/fulfillment, project controls, handovers, and sprints.
pub mod budget;
pub mod controls;
pub mod finance;
pub mod handovers;
pub mod product_feedback;
pub mod request_decisions;
pub mod requests;
pub mod risks;
pub mod sprints;

use crate::{Caller, Result, access, conflict, db, denied, invalid, missing};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

/// Monetary value in integer minor units plus ISO 4217 currency code (never float).
#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Money {
    pub amount: i64,
    pub currency: String,
}

#[derive(Debug, Clone)]
pub(crate) struct ProjectAccess {
    pub state: String,
    pub is_lead: bool,
    pub is_manager: bool,
    pub version: i64,
    pub target_on: Option<String>,
    pub baseline_target_on: Option<String>,
}

/// Validates a calendar date string (`YYYY-MM-DD`) including leap-year day bounds.
pub(crate) fn validate_date<'a>(raw: &'a str, field: &str) -> Result<&'a str> {
    let mut parts = raw.split('-');
    let (Some(y), Some(m), Some(d), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(invalid(field));
    };
    if y.len() != 4 || m.len() != 2 || d.len() != 2 {
        return Err(invalid(field));
    }
    let year: u32 = y.parse().map_err(|_| invalid(field))?;
    let month: u32 = m.parse().map_err(|_| invalid(field))?;
    let day: u32 = d.parse().map_err(|_| invalid(field))?;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400) {
                29
            } else {
                28
            }
        }
        _ => return Err(invalid(field)),
    };
    if day == 0 || day > max_day {
        return Err(invalid(field));
    }
    Ok(raw)
}

pub(crate) fn validate_opt_date<'a>(raw: Option<&'a str>, field: &str) -> Result<Option<&'a str>> {
    raw.map(|v| validate_date(v, field)).transpose()
}

pub(crate) fn validate_currency(raw: &str, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.len() != 3 || !trimmed.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_text(raw: &str, field: &str, min: usize, max: usize) -> Result<String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len < min || len > max {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_priority(raw: &str, field: &str) -> Result<String> {
    match raw {
        "low" | "medium" | "high" | "urgent" => Ok(raw.to_owned()),
        _ => Err(invalid(field)),
    }
}

/// Allocates the next human-readable key for `prefix` via the foundation `work_key_counters` table.
pub(crate) async fn next_key(conn: &mut PgConnection, org: Uuid, prefix: &str) -> Result<String> {
    let num: i64 = sqlx::query_scalar(
        "INSERT INTO work_key_counters(id, org_id, prefix, last_number)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (org_id, prefix)
         DO UPDATE SET last_number = work_key_counters.last_number + 1, updated_at = now()
         RETURNING last_number",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(prefix)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    Ok(format!("{prefix}-{num}"))
}

pub(crate) struct FulfillmentTaskInput<'a> {
    pub org_id: Uuid,
    pub actor_id: Uuid,
    pub project_id: Option<Uuid>,
    pub team_id: Option<Uuid>,
    pub assignee_id: Uuid,
    pub reporter_id: Uuid,
    pub priority: &'a str,
    pub title: &'a str,
    pub description: &'a str,
}

/// Atomically creates a fulfillment task in `tasks` using `work_key_counters` and UUIDv7 id.
/// Preserves the request's original `reporter_id`.
pub(crate) async fn create_fulfillment_task(
    conn: &mut PgConnection,
    input: FulfillmentTaskInput<'_>,
) -> Result<(Uuid, String)> {
    let prefix = match input.project_id {
        Some(project_id) => sqlx::query_scalar::<_, String>(
            "SELECT key FROM task_projects WHERE org_id = $1 AND id = $2",
        )
        .bind(input.org_id)
        .bind(project_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?,
        None => "WRK".to_owned(),
    };
    let key = next_key(conn, input.org_id, &prefix).await?;
    let task_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO tasks(
            id, org_id, key, title, description, type_key, category, priority,
            project_id, team_id, assignee_id, reporter_id
        ) VALUES ($1, $2, $3, $4, $5, 'request', 'todo', $6, $7, $8, $9, $10)",
    )
    .bind(task_id)
    .bind(input.org_id)
    .bind(&key)
    .bind(input.title)
    .bind(input.description)
    .bind(input.priority)
    .bind(input.project_id)
    .bind(input.team_id)
    .bind(input.assignee_id)
    .bind(input.reporter_id)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    crate::items::events::emit_item_assigned_if_readable(
        conn,
        input.org_id,
        task_id,
        input.actor_id,
        input.assignee_id,
        1,
    )
    .await?;
    Ok((task_id, key))
}

/// Resolves project read and manager flags using shared `access::PROJECT_READ`.
/// Non-member org admins NEVER see private projects (`404 not_found`).
pub(crate) async fn project_access(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
) -> Result<ProjectAccess> {
    let sql = format!(
        "SELECT
            p.state,
            p.lead_id = $2 AS is_lead,
            (p.lead_id = $2 OR $3 OR (p.visibility <> 'private' AND EXISTS(
                SELECT 1 FROM teams WHERE org_id = $1 AND id = p.owner_team_id AND lead_id = $2
            ))) AS is_manager,
            p.version,
            to_char(p.target_on, 'YYYY-MM-DD') AS target_on,
            to_char(p.baseline_target_on, 'YYYY-MM-DD') AS baseline_target_on
         FROM task_projects p
         WHERE p.org_id = $1 AND p.id = $5 AND {}",
        access::PROJECT_READ
    );
    let (state, is_lead, is_manager, version, target_on, baseline_target_on): (
        String,
        bool,
        bool,
        i64,
        Option<String>,
        Option<String>,
    ) = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(project_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    Ok(ProjectAccess {
        state,
        is_lead,
        is_manager: !caller.is_guest() && is_manager,
        version,
        target_on,
        baseline_target_on,
    })
}

/// Checks whether an active org member `user_id` can read `project_id` under `PROJECT_READ`.
pub(crate) async fn user_can_read_project(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    project_id: Uuid,
) -> Result<bool> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT om.role FROM org_members om
         JOIN users u ON u.id = om.user_id
         WHERE om.org_id = $1 AND om.user_id = $2
           AND om.deactivated_at IS NULL AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    let Some(role) = role else {
        return Ok(false);
    };
    let is_admin = matches!(role.as_str(), "owner" | "admin");
    let is_guest = role == "guest";
    let sql = format!(
        "SELECT EXISTS(
            SELECT 1 FROM task_projects p
            WHERE p.org_id = $1 AND p.id = $5 AND {}
        )",
        access::PROJECT_READ
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(user_id)
        .bind(is_admin)
        .bind(is_guest)
        .bind(project_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)
}

/// Checks whether a caller who ALREADY passed `PROJECT_READ` has an explicit Finance grant.
/// Leads, admins and owners receive no implicit budget access; guests are always denied.
pub(crate) async fn has_budget_access(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
    manage: bool,
) -> Result<bool> {
    if caller.is_guest() {
        return Ok(false);
    }
    let explicit: Option<bool> = sqlx::query_scalar(
        "SELECT can_manage FROM project_budget_access
         WHERE org_id = $1 AND project_id = $2 AND user_id = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(caller.user_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    Ok(match explicit {
        Some(can_manage) => !manage || can_manage,
        None => false,
    })
}

/// Enforces project visibility, finance permission, and active state for budget operations.
pub(crate) async fn require_budget_access(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
    manage: bool,
) -> Result<ProjectAccess> {
    let proj = project_access(conn, caller, project_id).await?;
    if !has_budget_access(conn, caller, project_id, manage).await? {
        return Err(denied());
    }
    if manage && proj.state != "active" {
        return Err(conflict());
    }
    Ok(proj)
}

pub(crate) async fn team_exists(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<bool> {
    // Lock the target team FOR KEY SHARE before any Work row lock so concurrent
    // team deletion (teams -> work_requests/work_request_steps/tasks) cannot deadlock.
    let row: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE")
            .bind(org_id)
            .bind(team_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?;
    Ok(row.is_some())
}

pub(crate) async fn is_team_lead(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 AND lead_id = $3)",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)
}

pub(crate) async fn leads_any_team(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM teams WHERE org_id = $1 AND lead_id = $2)")
        .bind(org_id)
        .bind(user_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)
}
