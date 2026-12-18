//! Project delivery controls: milestones, baseline target changes, minor-unit budgets, risks, and health.
use super::{
    Money, has_budget_access, project_access, require_budget_access, user_can_read_project,
    validate_currency, validate_date, validate_opt_date, validate_text,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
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
pub struct ProjectBudget {
    pub project_id: String,
    pub budget: Money,
    pub spent: Money,
    pub committed: Money,
    pub remaining: Money,
    pub is_overrun: bool,
    pub version: i64,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpsertBudget {
    pub expected_version: Option<i64>,
    pub budget: Money,
    pub spent: Money,
    pub committed: Money,
    pub note: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordBudgetPayment {
    pub expected_version: i64,
    pub payment: Money,
    pub reduce_committed_amount: Option<i64>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRisk {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub owner_id: String,
    pub severity: String,
    pub mitigation: String,
    pub target_on: Option<String>,
    pub status: String,
    pub resolution_note: String,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewRisk {
    pub title: String,
    pub owner_id: String,
    pub severity: String,
    #[serde(default)]
    pub mitigation: String,
    pub target_on: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchRisk {
    pub expected_version: i64,
    pub title: Option<String>,
    pub owner_id: Option<String>,
    pub severity: Option<String>,
    pub mitigation: Option<String>,
    pub target_on: Option<String>,
    pub status: Option<String>,
    pub resolution_note: Option<String>,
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

const RISK_COLS: &str = "
    id::text, project_id::text, title, owner_id::text, severity, mitigation,
    to_char(target_on, 'YYYY-MM-DD') AS target_on,
    status, resolution_note, resolved_by::text,
    to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS resolved_at,
    version,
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

#[derive(sqlx::FromRow)]
struct RiskRow {
    id: String,
    project_id: String,
    title: String,
    owner_id: String,
    severity: String,
    mitigation: String,
    target_on: Option<String>,
    status: String,
    resolution_note: String,
    resolved_by: Option<String>,
    resolved_at: Option<String>,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl From<RiskRow> for ProjectRisk {
    fn from(r: RiskRow) -> Self {
        Self {
            id: r.id,
            project_id: r.project_id,
            title: r.title,
            owner_id: r.owner_id,
            severity: r.severity,
            mitigation: r.mitigation,
            target_on: r.target_on,
            status: r.status,
            resolution_note: r.resolution_note,
            resolved_by: r.resolved_by,
            resolved_at: r.resolved_at,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

#[derive(sqlx::FromRow)]
struct BudgetRow {
    project_id: String,
    currency: String,
    budget_minor: i64,
    spent_minor: i64,
    committed_minor: i64,
    version: i64,
    updated_at: String,
}

fn to_budget(row: BudgetRow) -> Result<ProjectBudget> {
    let remaining = row
        .budget_minor
        .checked_sub(row.spent_minor)
        .and_then(|v| v.checked_sub(row.committed_minor))
        .ok_or_else(|| invalid("/budget/amount"))?;
    Ok(ProjectBudget {
        project_id: row.project_id,
        budget: Money {
            amount: row.budget_minor,
            currency: row.currency.clone(),
        },
        spent: Money {
            amount: row.spent_minor,
            currency: row.currency.clone(),
        },
        committed: Money {
            amount: row.committed_minor,
            currency: row.currency.clone(),
        },
        remaining: Money {
            amount: remaining,
            currency: row.currency,
        },
        is_overrun: remaining < 0,
        version: row.version,
        updated_at: row.updated_at,
    })
}

async fn load_budget_row(
    conn: &mut PgConnection,
    org_id: Uuid,
    project_id: Uuid,
) -> Result<Option<ProjectBudget>> {
    let row: Option<BudgetRow> = sqlx::query_as(
        "SELECT project_id::text, currency, budget_minor, spent_minor, committed_minor, version,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
         FROM project_budgets WHERE org_id = $1 AND project_id = $2",
    )
    .bind(org_id)
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    row.map(to_budget).transpose()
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
    let rows: Vec<MilestoneRow> = sqlx::query_as(&sql)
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
    let row: MilestoneRow = sqlx::query_as(&sql)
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
    let row: MilestoneRow = sqlx::query_as(&sql)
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

pub async fn list_target_changes(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectTargetChange>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    let rows: Vec<(String, String, String, String, Option<String>, String, String, i32, i32, String)> =
        sqlx::query_as(
            "SELECT id::text, project_id::text, actor_id::text,
                    to_char(baseline_target_on, 'YYYY-MM-DD'),
                    to_char(previous_target_on, 'YYYY-MM-DD'),
                    to_char(new_target_on, 'YYYY-MM-DD'),
                    reason, impacted_task_count, impacted_milestone_count,
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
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
        .map(
            |(
                id,
                project_id,
                actor_id,
                baseline_target_on,
                previous_target_on,
                new_target_on,
                reason,
                impacted_task_count,
                impacted_milestone_count,
                created_at,
            )| ProjectTargetChange {
                id,
                project_id,
                actor_id,
                baseline_target_on,
                previous_target_on,
                new_target_on,
                reason,
                impacted_task_count,
                impacted_milestone_count,
                project_version: proj.version,
                created_at,
            },
        )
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

pub async fn get_budget(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
) -> Result<ProjectBudget> {
    let mut tx = begin(pool, caller, false).await?;
    let _ = require_budget_access(&mut tx, caller, project_id, false).await?;
    load_budget_row(&mut tx, caller.org_id, project_id)
        .await?
        .ok_or_else(missing)
}

pub async fn upsert_budget(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    input: UpsertBudget,
) -> Result<ProjectBudget> {
    let mut tx = begin(pool, caller, true).await?;
    let _ = require_budget_access(&mut tx, caller, project_id, true).await?;

    let currency = validate_currency(&input.budget.currency, "/budget/currency")?;
    let spent_currency = validate_currency(&input.spent.currency, "/spent/currency")?;
    let committed_currency = validate_currency(&input.committed.currency, "/committed/currency")?;
    if currency != spent_currency || currency != committed_currency {
        return Err(invalid("/spent/currency"));
    }
    if input.budget.amount < 0 {
        return Err(invalid("/budget/amount"));
    }
    if input.spent.amount < 0 {
        return Err(invalid("/spent/amount"));
    }
    if input.committed.amount < 0 {
        return Err(invalid("/committed/amount"));
    }
    let _ = input
        .budget
        .amount
        .checked_sub(input.spent.amount)
        .and_then(|v| v.checked_sub(input.committed.amount))
        .ok_or_else(|| invalid("/budget/amount"))?;
    let note = match input.note.as_deref() {
        Some(n) => validate_text(n, "/note", 1, 500)?,
        None => String::new(),
    };

    let existing: Option<(String, i64)> = sqlx::query_as(
        "SELECT currency, version FROM project_budgets WHERE org_id = $1 AND project_id = $2",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    match existing {
        None => {
            if let Some(ev) = input.expected_version
                && ev != 0
            {
                return Err(conflict());
            }
            sqlx::query(
                "INSERT INTO project_budgets(id, org_id, project_id, currency, budget_minor, spent_minor, committed_minor)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(project_id)
            .bind(&currency)
            .bind(input.budget.amount)
            .bind(input.spent.amount)
            .bind(input.committed.amount)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        Some((existing_currency, current_version)) => {
            if existing_currency != currency {
                return Err(conflict());
            }
            if input.expected_version != Some(current_version) {
                return Err(conflict());
            }
            let updated = sqlx::query(
                "UPDATE project_budgets
                 SET budget_minor = $4, spent_minor = $5, committed_minor = $6,
                     version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND project_id = $2 AND version = $3",
            )
            .bind(caller.org_id)
            .bind(project_id)
            .bind(current_version)
            .bind(input.budget.amount)
            .bind(input.spent.amount)
            .bind(input.committed.amount)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
        }
    }

    sqlx::query(
        "INSERT INTO project_budget_entries(
            id, org_id, project_id, kind, currency, amount_minor, note, actor_id
         ) VALUES ($1, $2, $3, 'set', $4, $5, $6, $7)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&currency)
    .bind(input.budget.amount)
    .bind(&note)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let result = load_budget_row(&mut tx, caller.org_id, project_id)
        .await?
        .ok_or_else(missing)?;
    caller
        .audit(
            &mut tx,
            "work.project_budget_updated",
            "project",
            project_id,
            serde_json::json!({}),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Atomically records an invoice payment: reduces committed and increases spent in one transaction.
pub async fn record_budget_payment(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: RecordBudgetPayment,
) -> Result<ProjectBudget> {
    let mut tx = begin(pool, caller, true).await?;
    let _ = require_budget_access(&mut tx, caller, project_id, true).await?;

    let route = format!("/projects/{project_id}/budget/payments");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectBudget>(&mut tx).await? {
        return Ok(saved);
    }

    let currency = validate_currency(&input.payment.currency, "/payment/currency")?;
    if input.payment.amount <= 0 {
        return Err(invalid("/payment/amount"));
    }
    let note = match input.note.as_deref() {
        Some(n) => validate_text(n, "/note", 1, 500)?,
        None => String::new(),
    };

    let current: Option<(String, i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT currency, budget_minor, spent_minor, committed_minor, version
         FROM project_budgets WHERE org_id = $1 AND project_id = $2",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (existing_currency, _budget_minor, spent_minor, committed_minor, version) =
        current.ok_or_else(missing)?;
    if existing_currency != currency || version != input.expected_version {
        return Err(conflict());
    }

    let reduce_committed = match input.reduce_committed_amount {
        Some(v) => {
            if v < 0 || v > committed_minor {
                return Err(invalid("/reduceCommittedAmount"));
            }
            v
        }
        None => input.payment.amount.min(committed_minor),
    };
    let next_spent = spent_minor
        .checked_add(input.payment.amount)
        .ok_or_else(|| invalid("/payment/amount"))?;
    let next_committed = committed_minor
        .checked_sub(reduce_committed)
        .ok_or_else(|| invalid("/reduceCommittedAmount"))?;

    let updated = sqlx::query(
        "UPDATE project_budgets
         SET spent_minor = $4, committed_minor = $5, version = version + 1, updated_at = now()
         WHERE org_id = $1 AND project_id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(input.expected_version)
    .bind(next_spent)
    .bind(next_committed)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    sqlx::query(
        "INSERT INTO project_budget_entries(
            id, org_id, project_id, kind, currency, amount_minor,
            committed_delta_minor, spent_delta_minor, note, actor_id
         ) VALUES ($1, $2, $3, 'payment', $4, $5, $6, $7, $8, $9)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&currency)
    .bind(input.payment.amount)
    .bind(-reduce_committed)
    .bind(input.payment.amount)
    .bind(&note)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let result = load_budget_row(&mut tx, caller.org_id, project_id)
        .await?
        .ok_or_else(missing)?;
    caller
        .audit(
            &mut tx,
            "work.project_budget_payment_recorded",
            "project",
            project_id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn list_risks(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectRisk>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = project_access(&mut tx, caller, project_id).await?;
    let sql = format!(
        "SELECT {RISK_COLS} FROM project_risks
         WHERE org_id = $1 AND project_id = $2 AND id > $3
         ORDER BY id ASC LIMIT $4"
    );
    let rows: Vec<RiskRow> = sqlx::query_as(&sql)
        .bind(caller.org_id)
        .bind(project_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(
        rows.into_iter().map(ProjectRisk::from).collect(),
        limit,
        |r| r.id.clone(),
    ))
}

pub async fn create_risk(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: NewRisk,
) -> Result<ProjectRisk> {
    let mut tx = begin(pool, caller, true).await?;
    access::project(&mut tx, caller, project_id, true).await?;

    let route = format!("/projects/{project_id}/risks");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectRisk>(&mut tx).await? {
        return Ok(saved);
    }

    let title = validate_text(&input.title, "/title", 1, 160)?;
    let owner_id = parse_id(&input.owner_id, "/ownerId")?;
    if !user_can_read_project(&mut tx, caller.org_id, owner_id, project_id).await? {
        return Err(invalid("/ownerId"));
    }
    if !matches!(input.severity.as_str(), "low" | "medium" | "high") {
        return Err(invalid("/severity"));
    }
    let target_on = validate_opt_date(input.target_on.as_deref(), "/targetOn")?;
    let mitigation = input.mitigation.trim();
    if mitigation.chars().count() > 2000 {
        return Err(invalid("/mitigation"));
    }

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO project_risks(id, org_id, project_id, title, owner_id, severity, mitigation, target_on)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::date)
         RETURNING {RISK_COLS}"
    );
    let row: RiskRow = sqlx::query_as(&sql)
        .bind(id)
        .bind(caller.org_id)
        .bind(project_id)
        .bind(&title)
        .bind(owner_id)
        .bind(&input.severity)
        .bind(mitigation)
        .bind(target_on)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = ProjectRisk::from(row);
    caller
        .audit(
            &mut tx,
            "work.project_risk_created",
            "project_risk",
            id,
            serde_json::json!({ "projectId": project_id, "severity": input.severity }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn update_risk(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    risk_id: Uuid,
    input: PatchRisk,
) -> Result<ProjectRisk> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if proj.state != "active" {
        return Err(conflict());
    }

    let current: Option<(i64, String, Uuid, String, String, Option<String>, String, String)> =
        sqlx::query_as(
            "SELECT version, title, owner_id, severity, mitigation,
                    to_char(target_on, 'YYYY-MM-DD'), status, resolution_note
             FROM project_risks WHERE org_id = $1 AND project_id = $2 AND id = $3",
        )
        .bind(caller.org_id)
        .bind(project_id)
        .bind(risk_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    let (version, cur_title, cur_owner, cur_sev, cur_mit, cur_target, cur_status, cur_res) =
        current.ok_or_else(missing)?;

    if !proj.is_manager && cur_owner != caller.user_id {
        return Err(denied());
    }
    if caller.is_guest() {
        return Err(denied());
    }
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
    let severity = match input.severity.as_deref() {
        Some(s @ ("low" | "medium" | "high")) => s.to_owned(),
        Some(_) => return Err(invalid("/severity")),
        None => cur_sev,
    };
    let mitigation = match input.mitigation.as_deref() {
        Some(m) => {
            let t = m.trim();
            if t.chars().count() > 2000 {
                return Err(invalid("/mitigation"));
            }
            t.to_owned()
        }
        None => cur_mit,
    };
    let target_on = match input.target_on.as_deref() {
        Some(d) => Some(validate_date(d, "/targetOn")?.to_owned()),
        None => cur_target,
    };
    let status = match input.status.as_deref() {
        Some(s @ ("open" | "mitigated" | "accepted" | "resolved")) => s.to_owned(),
        Some(_) => return Err(invalid("/status")),
        None => cur_status,
    };
    let resolution_note = match input.resolution_note.as_deref() {
        Some(n) => {
            let t = n.trim();
            if t.chars().count() > 2000 {
                return Err(invalid("/resolutionNote"));
            }
            t.to_owned()
        }
        None => cur_res,
    };
    if matches!(status.as_str(), "resolved" | "accepted") && resolution_note.is_empty() {
        return Err(invalid("/resolutionNote"));
    }

    let resolved_by = if matches!(status.as_str(), "resolved" | "accepted") {
        Some(caller.user_id)
    } else {
        None
    };

    let sql = format!(
        "UPDATE project_risks
         SET title = $4, owner_id = $5, severity = $6, mitigation = $7,
             target_on = $8::text::date, status = $9, resolution_note = $10,
             resolved_by = $11,
             resolved_at = CASE WHEN $9 IN ('resolved', 'accepted') THEN COALESCE(resolved_at, now()) ELSE NULL END,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND project_id = $2 AND id = $3 AND version = $12
         RETURNING {RISK_COLS}"
    );
    let row: RiskRow = sqlx::query_as(&sql)
        .bind(caller.org_id)
        .bind(project_id)
        .bind(risk_id)
        .bind(&title)
        .bind(owner_id)
        .bind(&severity)
        .bind(&mitigation)
        .bind(&target_on)
        .bind(&status)
        .bind(&resolution_note)
        .bind(resolved_by)
        .bind(input.expected_version)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?;
    caller
        .audit(
            &mut tx,
            "work.project_risk_updated",
            "project_risk",
            risk_id,
            serde_json::json!({ "projectId": project_id, "status": status }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(ProjectRisk::from(row))
}

/// Computes project health and controls summary while redacting budget figures for unauthorized callers.
pub async fn get_controls(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
) -> Result<ProjectControls> {
    let mut tx = begin(pool, caller, false).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;

    let (deliverable_total, deliverable_done, overdue_tasks, target_exceeded, due_after_publish): (
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = sqlx::query_as(
        "SELECT
            count(*) FILTER (WHERE category <> 'declined'),
            count(*) FILTER (WHERE category = 'done'),
            count(*) FILTER (WHERE category NOT IN ('done', 'declined') AND due_on < CURRENT_DATE),
            count(*) FILTER (WHERE category NOT IN ('done', 'declined')
                AND $3::text::date IS NOT NULL
                AND GREATEST(due_on, publish_on) > $3::text::date),
            count(*) FILTER (WHERE category NOT IN ('done', 'declined')
                AND due_on IS NOT NULL AND publish_on IS NOT NULL AND due_on > publish_on)
         FROM tasks
         WHERE org_id = $1 AND project_id = $2",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&proj.target_on)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let blocked_tasks: i64 = sqlx::query_scalar(
        "SELECT count(DISTINCT t.id)
         FROM tasks t
         JOIN work_relations r ON r.org_id = t.org_id AND r.source_id = t.id AND r.kind = 'requires'
         JOIN tasks dep ON dep.org_id = r.org_id AND dep.id = r.target_id
         WHERE t.org_id = $1 AND t.project_id = $2
           AND t.category NOT IN ('done', 'declined')
           AND dep.category NOT IN ('done', 'declined')",
    )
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

    let can_see_budget = has_budget_access(&mut tx, caller, project_id, proj.is_lead, false).await?;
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
