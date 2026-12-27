//! Project delivery controls: milestones, baseline target changes, and health summary.
pub use super::budget::{
    ProjectBudget, RecordBudgetPayment, UpsertBudget, get_budget, record_budget_payment,
    upsert_budget,
};
pub use super::finance::{
    ProjectFinanceAccess, UpsertFinanceAccess, list_finance_access, revoke_finance_access,
    upsert_finance_access,
};
pub use super::risks::{NewRisk, PatchRisk, ProjectRisk, create_risk, list_risks, update_risk};

use super::{
    budget::load_budget_row, has_budget_access, project_access, user_can_read_project,
    validate_date, validate_text,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMilestone {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub owner_id: String,
    pub target_on: String,
    pub baseline_target_on: String,
    pub is_required: bool,
    pub status: String,
    pub completed_at: Option<String>,
    pub notes: String,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewMilestone {
    pub title: String,
    pub owner_id: String,
    pub target_on: String,
    pub is_required: Option<bool>,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchMilestone {
    pub expected_version: i64,
    pub title: Option<String>,
    pub owner_id: Option<String>,
    pub target_on: Option<String>,
    pub is_required: Option<bool>,
    pub status: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTargetChange {
    pub id: String,
    pub project_id: String,
    pub actor_id: String,
    pub baseline_target_on: String,
    pub previous_target_on: Option<String>,
    pub new_target_on: String,
    pub reason: String,
    pub impacted_task_count: i32,
    pub impacted_milestone_count: i32,
    pub project_version: i64,
    pub created_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewTargetChange {
    pub expected_version: i64,
    pub new_target_on: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectControls {
    pub project_id: String,
    pub state: String,
    pub version: i64,
    pub health: String,
    pub health_reasons: Vec<String>,
    pub baseline_target_on: Option<String>,
    pub target_on: Option<String>,
    pub deliverable_total: i64,
    pub deliverable_done: i64,
    pub open_high_risk_count: i64,
    pub pending_handover_id: Option<String>,
    pub budget: Option<ProjectBudget>,
}

const MILESTONE_COLS: &str = "
    id::text, project_id::text, title, owner_id::text,
    to_char(target_on, 'YYYY-MM-DD') AS target_on,
    to_char(baseline_target_on, 'YYYY-MM-DD') AS baseline_target_on,
    is_required, status,
    to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS completed_at,
    notes, version,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

#[derive(sqlx::FromRow)]
struct MilestoneRow {
    id: String,
    project_id: String,
    title: String,
    owner_id: String,
    target_on: String,
    baseline_target_on: String,
    is_required: bool,
    status: String,
    completed_at: Option<String>,
    notes: String,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl From<MilestoneRow> for ProjectMilestone {
    fn from(r: MilestoneRow) -> Self {
        Self {
            id: r.id,
            project_id: r.project_id,
            title: r.title,
            owner_id: r.owner_id,
            target_on: r.target_on,
            baseline_target_on: r.baseline_target_on,
            is_required: r.is_required,
            status: r.status,
            completed_at: r.completed_at,
            notes: r.notes,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

pub async fn list_milestones(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectMilestone>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = project_access(&mut tx, caller, project_id).await?;
    let sql = format!(
        "SELECT {MILESTONE_COLS} FROM project_milestones
         WHERE org_id = $1 AND project_id = $2 AND id > $3
         ORDER BY id ASC LIMIT $4"
    );
    let rows: Vec<MilestoneRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(
        rows.into_iter().map(ProjectMilestone::from).collect(),
        limit,
        |m| m.id.clone(),
    ))
}

pub async fn create_milestone(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: NewMilestone,
) -> Result<ProjectMilestone> {
    let mut tx = begin(pool, caller, true).await?;
    access::project(&mut tx, caller, project_id, true).await?;

    let route = format!("/projects/{project_id}/milestones");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectMilestone>(&mut tx).await? {
        return Ok(saved);
    }

    let title = validate_text(&input.title, "/title", 1, 160)?;
    let owner_id = parse_id(&input.owner_id, "/ownerId")?;
    if !user_can_read_project(&mut tx, caller.org_id, owner_id, project_id).await? {
        return Err(invalid("/ownerId"));
    }
    let target_on = validate_date(&input.target_on, "/targetOn")?;
    let is_required = input.is_required.unwrap_or(true);
    let notes = input.notes.trim();
    if notes.chars().count() > 2000 {
        return Err(invalid("/notes"));
    }

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO project_milestones(id, org_id, project_id, title, owner_id, target_on, baseline_target_on, is_required, notes)
         VALUES ($1, $2, $3, $4, $5, $6::text::date, $6::text::date, $7, $8)
         RETURNING {MILESTONE_COLS}"
    );
    let row: MilestoneRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(caller.org_id)
        .bind(project_id)
        .bind(&title)
        .bind(owner_id)
        .bind(target_on)
        .bind(is_required)
        .bind(notes)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = ProjectMilestone::from(row);
    caller
        .audit(
            &mut tx,
            "work.project_milestone_created",
            "project_milestone",
            id,
            serde_json::json!({ "projectId": project_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn update_milestone(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    milestone_id: Uuid,
    input: PatchMilestone,
) -> Result<ProjectMilestone> {
    let mut tx = begin(pool, caller, true).await?;
    access::project(&mut tx, caller, project_id, true).await?;

    let current: Option<(i64, String, Uuid, String, bool, String, String)> = sqlx::query_as(
        "SELECT version, title, owner_id, to_char(target_on, 'YYYY-MM-DD'), is_required, status, notes
         FROM project_milestones WHERE org_id = $1 AND project_id = $2 AND id = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(milestone_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (version, cur_title, cur_owner, cur_target, cur_required, cur_status, cur_notes) =
        current.ok_or_else(missing)?;
    if version != input.expected_version {
        return Err(conflict());
    }

    let title = match input.title.as_deref() {
        Some(v) => validate_text(v, "/title", 1, 160)?,
        None => cur_title,
    };
    let owner_id = match input.owner_id.as_deref() {
        Some(v) => {
            let oid = parse_id(v, "/ownerId")?;
            if !user_can_read_project(&mut tx, caller.org_id, oid, project_id).await? {
                return Err(invalid("/ownerId"));
            }
            oid
        }
        None => cur_owner,
    };
    let target_on = match input.target_on.as_deref() {
        Some(v) => validate_date(v, "/targetOn")?.to_owned(),
        None => cur_target,
    };
    let is_required = input.is_required.unwrap_or(cur_required);
    let status = match input.status.as_deref() {
        Some(s @ ("planned" | "completed" | "missed")) => s.to_owned(),
        Some(_) => return Err(invalid("/status")),
        None => cur_status,
    };
    let notes = match input.notes.as_deref() {
        Some(n) => {
            let trimmed = n.trim();
            if trimmed.chars().count() > 2000 {
                return Err(invalid("/notes"));
            }
            trimmed.to_owned()
        }
        None => cur_notes,
    };

    let sql = format!(
        "UPDATE project_milestones
         SET title = $4, owner_id = $5, target_on = $6::text::date, is_required = $7,
             status = $8, notes = $9,
             completed_at = CASE WHEN $8 = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND project_id = $2 AND id = $3 AND version = $10
         RETURNING {MILESTONE_COLS}"
    );
    let row: MilestoneRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .bind(milestone_id)
        .bind(&title)
        .bind(owner_id)
        .bind(&target_on)
        .bind(is_required)
        .bind(&status)
        .bind(&notes)
        .bind(input.expected_version)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?;
    caller
        .audit(
            &mut tx,
            "work.project_milestone_updated",
            "project_milestone",
            milestone_id,
            serde_json::json!({ "projectId": project_id, "status": status }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(ProjectMilestone::from(row))
}

#[derive(sqlx::FromRow)]
struct TargetChangeRow {
    id: String,
    project_id: String,
    actor_id: String,
    baseline_target_on: String,
    previous_target_on: Option<String>,
    new_target_on: String,
    reason: String,
    impacted_task_count: i32,
    impacted_milestone_count: i32,
    created_at: String,
}

pub async fn list_target_changes(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectTargetChange>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    let rows: Vec<TargetChangeRow> = sqlx::query_as(
        "SELECT id::text, project_id::text, actor_id::text,
                to_char(baseline_target_on, 'YYYY-MM-DD') AS baseline_target_on,
                to_char(previous_target_on, 'YYYY-MM-DD') AS previous_target_on,
                to_char(new_target_on, 'YYYY-MM-DD') AS new_target_on,
                reason, impacted_task_count, impacted_milestone_count,
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at
         FROM project_target_changes
         WHERE org_id = $1 AND project_id = $2 AND id > $3
         ORDER BY id ASC LIMIT $4",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    let data = rows
        .into_iter()
        .map(|r| ProjectTargetChange {
            id: r.id,
            project_id: r.project_id,
            actor_id: r.actor_id,
            baseline_target_on: r.baseline_target_on,
            previous_target_on: r.previous_target_on,
            new_target_on: r.new_target_on,
            reason: r.reason,
            impacted_task_count: r.impacted_task_count,
            impacted_milestone_count: r.impacted_milestone_count,
            project_version: proj.version,
            created_at: r.created_at,
        })
        .collect();
    Ok(Page::new(data, limit, |c| c.id.clone()))
}

/// Updates the project's target date with a required reason while preserving its initial baseline
/// and never shifting child task or milestone dates automatically.
pub async fn record_target_change(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: NewTargetChange,
) -> Result<ProjectTargetChange> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }
    if proj.state != "active" {
        return Err(conflict());
    }

    let route = format!("/projects/{project_id}/target-changes");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectTargetChange>(&mut tx).await? {
        return Ok(saved);
    }

    if proj.version != input.expected_version {
        return Err(conflict());
    }
    let new_target = validate_date(&input.new_target_on, "/newTargetOn")?;
    let reason = validate_text(&input.reason, "/reason", 1, 500)?;

    let baseline = proj
        .baseline_target_on
        .clone()
        .or_else(|| proj.target_on.clone())
        .unwrap_or_else(|| new_target.to_owned());

    let updated = sqlx::query(
        "UPDATE task_projects
         SET baseline_target_on = COALESCE(baseline_target_on, target_on, $4::text::date),
             target_on = $4::text::date,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(input.expected_version)
    .bind(new_target)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let impacted_tasks: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM tasks
         WHERE org_id = $1 AND project_id = $2
           AND category NOT IN ('done', 'declined')
           AND GREATEST(due_on, publish_on) > $3::text::date",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(new_target)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let impacted_milestones: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM project_milestones
         WHERE org_id = $1 AND project_id = $2
           AND status <> 'completed'
           AND target_on > $3::text::date",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(new_target)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let impacted_task_count = i32::try_from(impacted_tasks).unwrap_or(i32::MAX);
    let impacted_milestone_count = i32::try_from(impacted_milestones).unwrap_or(i32::MAX);
    let id = Uuid::now_v7();
    let created_at: String = sqlx::query_scalar(
        "INSERT INTO project_target_changes(
            id, org_id, project_id, actor_id, baseline_target_on, previous_target_on,
            new_target_on, reason, impacted_task_count, impacted_milestone_count
         ) VALUES ($1, $2, $3, $4, $5::text::date, $6::text::date, $7::text::date, $8, $9, $10)
         RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(project_id)
    .bind(caller.user_id)
    .bind(&baseline)
    .bind(&proj.target_on)
    .bind(new_target)
    .bind(&reason)
    .bind(impacted_task_count)
    .bind(impacted_milestone_count)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let result = ProjectTargetChange {
        id: id.to_string(),
        project_id: project_id.to_string(),
        actor_id: caller.user_id.to_string(),
        baseline_target_on: baseline,
        previous_target_on: proj.target_on,
        new_target_on: new_target.to_owned(),
        reason,
        impacted_task_count,
        impacted_milestone_count,
        project_version: proj.version + 1,
        created_at,
    };
    caller
        .audit(
            &mut tx,
            "work.project_target_changed",
            "project",
            project_id,
            serde_json::json!({ "changeId": id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Computes project health and controls summary while redacting budget figures for unauthorized callers.
pub async fn get_controls(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
) -> Result<ProjectControls> {
    let mut tx = begin(pool, caller, false).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;

    let (deliverable_total, deliverable_done) =
        deliverables(&mut tx, caller.org_id, project_id).await?;
    let (overdue_tasks, target_exceeded, due_after_publish): (i64, i64, i64) = sqlx::query_as(
        "SELECT
            count(*) FILTER (WHERE category NOT IN ('done', 'declined') AND due_on < CURRENT_DATE),
            count(*) FILTER (WHERE category NOT IN ('done', 'declined')
                AND $3::text::date IS NOT NULL
                AND GREATEST(due_on, publish_on) > $3::text::date),
            count(*) FILTER (WHERE category NOT IN ('done', 'declined')
                AND due_on IS NOT NULL AND publish_on IS NOT NULL AND due_on > publish_on)
         FROM tasks
         WHERE org_id = $1 AND project_id = $2 AND NOT is_archived AND type_key <> 'epic'",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&proj.target_on)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let blocked_sql = format!(
        "SELECT count(*) FROM tasks w
         WHERE w.org_id = $1 AND w.project_id = $2 AND NOT w.is_archived
           AND w.type_key <> 'epic' AND w.category NOT IN ('done', 'declined') AND {}",
        crate::items::ACTIVE_BLOCKER
    );
    let blocked_tasks: i64 = sqlx::query_scalar(AssertSqlSafe(blocked_sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;

    let overdue_milestones: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM project_milestones
         WHERE org_id = $1 AND project_id = $2
           AND is_required AND status <> 'completed' AND target_on < CURRENT_DATE",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let open_high_risk_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM project_risks
         WHERE org_id = $1 AND project_id = $2 AND status = 'open' AND severity = 'high'",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let pending_handover_id: Option<String> = sqlx::query_scalar(
        "SELECT id::text FROM project_handovers
         WHERE org_id = $1 AND project_id = $2 AND status = 'pending'",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    let can_see_budget = has_budget_access(&mut tx, caller, project_id, false).await?;
    let budget = if can_see_budget {
        load_budget_row(&mut tx, caller.org_id, project_id).await?
    } else {
        None
    };

    let mut health_reasons = Vec::new();
    if overdue_tasks > 0 {
        health_reasons.push("overdue_task".to_owned());
    }
    if blocked_tasks > 0 {
        health_reasons.push("blocked_task".to_owned());
    }
    if overdue_milestones > 0 {
        health_reasons.push("overdue_milestone".to_owned());
    }
    if target_exceeded > 0 {
        health_reasons.push("target_exceeded".to_owned());
    }
    if due_after_publish > 0 {
        health_reasons.push("due_after_publish".to_owned());
    }
    if open_high_risk_count > 0 {
        health_reasons.push("high_risk".to_owned());
    }
    if let Some(ref b) = budget
        && b.is_overrun
    {
        health_reasons.push("budget_overrun".to_owned());
    }

    let health = if proj.state == "archived" {
        "archived"
    } else if proj.state == "closed" {
        "accepted"
    } else if !health_reasons.is_empty() {
        "at_risk"
    } else if deliverable_total == 0 {
        "planning"
    } else if deliverable_total == deliverable_done {
        "complete"
    } else {
        "on_track"
    };

    Ok(ProjectControls {
        project_id: project_id.to_string(),
        state: proj.state,
        version: proj.version,
        health: health.to_owned(),
        health_reasons,
        baseline_target_on: proj.baseline_target_on,
        target_on: proj.target_on,
        deliverable_total,
        deliverable_done,
        open_high_risk_count,
        pending_handover_id,
        budget,
    })
}

pub(super) async fn deliverables(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    project_id: Uuid,
) -> Result<(i64, i64)> {
    sqlx::query_as(
        "SELECT count(*),
                count(*) FILTER (
                    WHERE w.category = 'done'
                      AND NOT EXISTS (
                          WITH RECURSIVE sub(id, depth, path) AS (
                              SELECT c.id, 1, ARRAY[c.id]
                              FROM tasks c
                              WHERE c.org_id = w.org_id
                                AND c.parent_id = w.id
                                AND NOT c.is_archived
                              UNION ALL
                              SELECT c.id, s.depth + 1, s.path || c.id
                              FROM tasks c
                              JOIN sub s ON c.org_id = w.org_id AND c.parent_id = s.id
                              WHERE NOT c.is_archived
                                AND NOT (c.id = ANY(s.path))
                                AND s.depth < 16
                          )
                          SELECT 1 FROM sub s
                          JOIN tasks d ON d.org_id = w.org_id AND d.id = s.id
                          WHERE NOT d.is_archived
                            AND d.category NOT IN ('done', 'declined')
                      )
                )
        FROM tasks w WHERE w.org_id=$1 AND w.project_id=$2 AND NOT w.is_archived
        AND w.type_key <> 'epic' AND w.category <> 'declined'
        AND (w.parent_id IS NULL OR EXISTS (SELECT 1 FROM tasks parent
          WHERE parent.org_id=w.org_id AND parent.id=w.parent_id AND parent.type_key='epic'))",
    )
    .bind(org_id)
    .bind(project_id)
    .fetch_one(conn)
    .await
    .map_err(db)
}
