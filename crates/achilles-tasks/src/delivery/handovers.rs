//! Project handover review and delivery lifecycle transitions (archive, restore, reopen).
use super::{project_access, user_can_read_project, validate_opt_date, validate_text};
use crate::{
    Caller, Page, PageQuery, Result, begin, conflict,
    contexts::{self, WorkProject},
    db, denied, invalid, missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHandover {
    pub id: String,
    pub project_id: String,
    pub submitted_by: String,
    pub recipient_id: String,
    pub summary: String,
    pub proof: String,
    pub risk_acceptance_note: Option<String>,
    pub review_on: Option<String>,
    pub status: String,
    pub decided_by: Option<String>,
    pub decided_at: Option<String>,
    pub decision_note: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewHandover {
    pub recipient_id: String,
    pub summary: String,
    pub proof: String,
    pub risk_acceptance_note: Option<String>,
    pub review_on: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideHandover {
    pub expected_version: i64,
    pub decision: String,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectVersionAction {
    pub expected_version: i64,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReopenProject {
    pub expected_version: i64,
    pub reason: String,
}

const HANDOVER_COLS: &str = "
    id::text, project_id::text, submitted_by::text, recipient_id::text,
    summary, proof, risk_acceptance_note,
    to_char(review_on, 'YYYY-MM-DD') AS review_on,
    status, decided_by::text,
    to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS decided_at,
    decision_note, version,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

#[derive(sqlx::FromRow)]
struct HandoverRow {
    id: String,
    project_id: String,
    submitted_by: String,
    recipient_id: String,
    summary: String,
    proof: String,
    risk_acceptance_note: Option<String>,
    review_on: Option<String>,
    status: String,
    decided_by: Option<String>,
    decided_at: Option<String>,
    decision_note: Option<String>,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl From<HandoverRow> for ProjectHandover {
    fn from(r: HandoverRow) -> Self {
        Self {
            id: r.id,
            project_id: r.project_id,
            submitted_by: r.submitted_by,
            recipient_id: r.recipient_id,
            summary: r.summary,
            proof: r.proof,
            risk_acceptance_note: r.risk_acceptance_note,
            review_on: r.review_on,
            status: r.status,
            decided_by: r.decided_by,
            decided_at: r.decided_at,
            decision_note: r.decision_note,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

/// Checks handover readiness preconditions: >= 1 deliverable, all deliverables done, all required
/// milestones completed, and written risk acceptance when open risks remain.
async fn verify_handover_ready(
    conn: &mut PgConnection,
    org_id: Uuid,
    project_id: Uuid,
    risk_acceptance_note: Option<&str>,
) -> Result<()> {
    let (total, open): (i64, i64) = sqlx::query_as(
        "SELECT
            count(*) FILTER (WHERE category <> 'declined'),
            count(*) FILTER (WHERE category NOT IN ('done', 'declined'))
         FROM tasks WHERE org_id = $1 AND project_id = $2",
    )
    .bind(org_id)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if total == 0 || open > 0 {
        return Err(conflict());
    }

    let incomplete_milestones: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM project_milestones
         WHERE org_id = $1 AND project_id = $2 AND is_required AND status <> 'completed'",
    )
    .bind(org_id)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if incomplete_milestones > 0 {
        return Err(conflict());
    }

    let open_risks: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM project_risks
         WHERE org_id = $1 AND project_id = $2 AND status = 'open'",
    )
    .bind(org_id)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if open_risks > 0 && risk_acceptance_note.is_none_or(|n| n.trim().is_empty()) {
        return Err(conflict());
    }
    Ok(())
}

pub async fn list_handovers(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectHandover>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = project_access(&mut tx, caller, project_id).await?;
    let sql = format!(
        "SELECT {HANDOVER_COLS} FROM project_handovers
         WHERE org_id = $1 AND project_id = $2 AND id > $3
         ORDER BY id ASC LIMIT $4"
    );
    let rows: Vec<HandoverRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(
        rows.into_iter().map(ProjectHandover::from).collect(),
        limit,
        |h| h.id.clone(),
    ))
}

pub async fn submit_handover(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: NewHandover,
) -> Result<ProjectHandover> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }

    let route = format!("/projects/{project_id}/handovers");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectHandover>(&mut tx).await? {
        return Ok(saved);
    }

    if proj.state != "active" {
        return Err(conflict());
    }
    let recipient_id = parse_id(&input.recipient_id, "/recipientId")?;
    if recipient_id == caller.user_id {
        return Err(denied());
    }
    let Some(recipient_member) =
        achilles_contacts::find_membership(&mut *tx, caller.org_id, recipient_id).await?
    else {
        return Err(invalid("/recipientId"));
    };
    if !recipient_member.can_manage_people()
        || !user_can_read_project(&mut tx, caller.org_id, recipient_id, project_id).await?
    {
        return Err(invalid("/recipientId"));
    }

    let summary = validate_text(&input.summary, "/summary", 1, 1000)?;
    let proof = validate_text(&input.proof, "/proof", 1, 2000)?;
    let risk_acceptance = input
        .risk_acceptance_note
        .as_deref()
        .map(|s| validate_text(s, "/riskAcceptanceNote", 1, 1000))
        .transpose()?;
    let review_on = validate_opt_date(input.review_on.as_deref(), "/reviewOn")?;

    verify_handover_ready(&mut tx, caller.org_id, project_id, risk_acceptance.as_deref()).await?;

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO project_handovers(
            id, org_id, project_id, submitted_by, recipient_id, summary, proof,
            risk_acceptance_note, review_on
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::date)
         RETURNING {HANDOVER_COLS}"
    );
    let row: HandoverRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(caller.org_id)
        .bind(project_id)
        .bind(caller.user_id)
        .bind(recipient_id)
        .bind(&summary)
        .bind(&proof)
        .bind(&risk_acceptance)
        .bind(review_on)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = ProjectHandover::from(row);
    caller
        .audit(
            &mut tx,
            "work.project_handover_submitted",
            "project_handover",
            id,
            serde_json::json!({ "projectId": project_id, "recipientId": recipient_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn decide_handover(
    pool: &PgPool,
    caller: &Caller,
    handover_id: Uuid,
    key: &str,
    input: DecideHandover,
) -> Result<ProjectHandover> {
    let mut tx = begin(pool, caller, true).await?;
    let current: Option<(Uuid, Uuid, Uuid, Option<String>, String, i64)> = sqlx::query_as(
        "SELECT project_id, submitted_by, recipient_id, risk_acceptance_note, status, version
         FROM project_handovers WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(handover_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (project_id, submitted_by, recipient_id, risk_acceptance_note, status, version) =
        current.ok_or_else(missing)?;

    // Check project read first: non-member admin on private project gets 404.
    let proj = project_access(&mut tx, caller, project_id).await?;
    // Only the designated recipient (never the submitter) may decide.
    if caller.is_guest() || caller.user_id != recipient_id || caller.user_id == submitted_by {
        return Err(denied());
    }

    let route = format!("/handovers/{handover_id}/decide");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectHandover>(&mut tx).await? {
        return Ok(saved);
    }

    if status != "pending" || version != input.expected_version || proj.state != "active" {
        return Err(conflict());
    }

    let (next_status, note) = match input.decision.as_str() {
        "accept" => {
            verify_handover_ready(
                &mut tx,
                caller.org_id,
                project_id,
                risk_acceptance_note.as_deref(),
            )
            .await?;
            let note = input
                .reason
                .as_deref()
                .map(|r| validate_text(r, "/reason", 1, 500))
                .transpose()?;
            // Accepting a handover locks delivery by moving the project to `closed`.
            sqlx::query(
                "UPDATE task_projects
                 SET state = 'closed', version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND state = 'active'",
            )
            .bind(caller.org_id)
            .bind(project_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            ("accepted", note)
        }
        "return" => {
            let reason = validate_text(
                input.reason.as_deref().unwrap_or(""),
                "/reason",
                1,
                500,
            )?;
            ("returned", Some(reason))
        }
        _ => return Err(invalid("/decision")),
    };

    let sql = format!(
        "UPDATE project_handovers
         SET status = $4, decided_by = $5, decided_at = now(), decision_note = $6,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3
         RETURNING {HANDOVER_COLS}"
    );
    let row: HandoverRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(handover_id)
        .bind(input.expected_version)
        .bind(next_status)
        .bind(caller.user_id)
        .bind(&note)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?;
    let result = ProjectHandover::from(row);
    let audit_action = if next_status == "accepted" {
        "work.project_handover_accepted"
    } else {
        "work.project_handover_returned"
    };
    caller
        .audit(
            &mut tx,
            audit_action,
            "project_handover",
            handover_id,
            serde_json::json!({ "projectId": project_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn archive_project(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: ProjectVersionAction,
) -> Result<WorkProject> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }

    let route = format!("/projects/{project_id}/archive");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkProject>(&mut tx).await? {
        return contexts::project(&mut tx, caller, project_id).await;
    }

    if !matches!(proj.state.as_str(), "active" | "closed") || proj.version != input.expected_version
    {
        return Err(conflict());
    }

    sqlx::query(
        "INSERT INTO project_lifecycle_states(id, org_id, project_id, archived_from_state, last_actor_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, project_id)
         DO UPDATE SET archived_from_state = EXCLUDED.archived_from_state,
                       last_actor_id = EXCLUDED.last_actor_id,
                       updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&proj.state)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let updated = sqlx::query(
        "UPDATE task_projects SET state = 'archived', version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let result = contexts::project(&mut tx, caller, project_id).await?;
    caller
        .audit(
            &mut tx,
            "work.project_archived",
            "project",
            project_id,
            serde_json::json!({ "fromState": proj.state }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn restore_project(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: ProjectVersionAction,
) -> Result<WorkProject> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }

    let route = format!("/projects/{project_id}/restore");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkProject>(&mut tx).await? {
        return contexts::project(&mut tx, caller, project_id).await;
    }

    if proj.state != "archived" || proj.version != input.expected_version {
        return Err(conflict());
    }

    let stored_from: Option<Option<String>> = sqlx::query_scalar(
        "SELECT archived_from_state FROM project_lifecycle_states
         WHERE org_id = $1 AND project_id = $2",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    let target_state = match stored_from.flatten() {
        Some(s) if matches!(s.as_str(), "active" | "closed") => s,
        _ => {
            let has_accepted: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM project_handovers
                    WHERE org_id = $1 AND project_id = $2 AND status = 'accepted'
                 )",
            )
            .bind(caller.org_id)
            .bind(project_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
            if has_accepted {
                "closed".to_owned()
            } else {
                "active".to_owned()
            }
        }
    };

    let updated = sqlx::query(
        "UPDATE task_projects SET state = $4, version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(input.expected_version)
    .bind(&target_state)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let result = contexts::project(&mut tx, caller, project_id).await?;
    caller
        .audit(
            &mut tx,
            "work.project_restored",
            "project",
            project_id,
            serde_json::json!({ "toState": target_state }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn reopen_project(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: ReopenProject,
) -> Result<WorkProject> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    // Reopen requires project lead or org admin with project read (private non-member already 404).
    if caller.is_guest() || (!proj.is_lead && !caller.is_org_admin()) {
        return Err(denied());
    }

    let route = format!("/projects/{project_id}/reopen");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkProject>(&mut tx).await? {
        return contexts::project(&mut tx, caller, project_id).await;
    }

    if proj.state != "closed" || proj.version != input.expected_version {
        return Err(conflict());
    }
    let reason = validate_text(&input.reason, "/reason", 1, 500)?;

    sqlx::query(
        "INSERT INTO project_lifecycle_states(id, org_id, project_id, last_reason, last_actor_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, project_id)
         DO UPDATE SET last_reason = EXCLUDED.last_reason,
                       last_actor_id = EXCLUDED.last_actor_id,
                       updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&reason)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let updated = sqlx::query(
        "UPDATE task_projects SET state = 'active', version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let result = contexts::project(&mut tx, caller, project_id).await?;
    caller
        .audit(
            &mut tx,
            "work.project_reopened",
            "project",
            project_id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
