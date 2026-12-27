//! Unified Requests types, ACL evaluation, safe redaction, queries, and creation.
pub use super::request_decisions::{
    DecideServiceRequest, DecideWorkRequest, FulfillRequest, ResolveRequest, ResubmitRequest,
    decide_service_request, decide_work_request, fulfill_request, resolve_request,
    resubmit_request,
};

use super::{
    is_team_lead, leads_any_team, next_key, project_access, team_exists, user_can_read_project,
    validate_priority, validate_text,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RequestStep {
    pub id: String,
    pub revision: i32,
    pub name: String,
    pub approver_id: Option<String>,
    pub team_id: Option<String>,
    pub status: String,
    pub decided_by: Option<String>,
    pub decided_at: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkRequest {
    pub id: String,
    pub request_number: String,
    pub service_id: String,
    pub form_version: i32,
    pub title: String,
    pub description: String,
    pub reporter_id: String,
    pub project_id: Option<String>,
    pub destination_team_id: Option<String>,
    pub priority: String,
    pub answers: serde_json::Value,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub decision_status: String,
    pub decision_reason: Option<String>,
    pub reviewer_id: Option<String>,
    pub fulfillment_mode: String,
    pub fulfillment_status: String,
    pub fulfillment_step_id: Option<String>,
    pub result_item_id: Option<String>,
    pub result_item_key: Option<String>,
    pub has_result_access: bool,
    pub revision: i32,
    pub version: i64,
    pub steps: Vec<RequestStep>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct RequestListQuery {
    pub queue: Option<String>,
    pub service_id: Option<String>,
    pub project_id: Option<String>,
    pub team_id: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewApprovalStep {
    pub name: String,
    pub approver_id: Option<String>,
    pub team_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewWorkRequest {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub project_id: Option<String>,
    pub destination_team_id: Option<String>,
    pub priority: Option<String>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewServiceRequest {
    pub service_id: String,
    pub form_version: Option<i32>,
    pub title: String,
    pub description: Option<String>,
    pub answers: Option<serde_json::Value>,
    pub project_id: Option<String>,
    pub destination_team_id: Option<String>,
    pub priority: Option<String>,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub approvers: Option<Vec<NewApprovalStep>>,
}

#[derive(sqlx::FromRow)]
pub(crate) struct RawRequest {
    pub id: Uuid,
    pub request_number: String,
    pub service_id: String,
    pub form_version: i32,
    pub title: String,
    pub description: String,
    pub reporter_id: Uuid,
    pub project_id: Option<Uuid>,
    pub destination_team_id: Option<Uuid>,
    pub team_detached: bool,
    pub priority: String,
    pub answers: serde_json::Value,
    pub source_kind: Option<String>,
    pub source_id: Option<String>,
    pub decision_status: String,
    pub decision_reason: Option<String>,
    pub reviewer_id: Option<Uuid>,
    pub fulfillment_mode: String,
    pub fulfillment_status: String,
    pub result_item_id: Option<Uuid>,
    pub revision: i32,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(sqlx::FromRow)]
pub(crate) struct RawStep {
    pub id: Uuid,
    pub revision: i32,
    pub name: String,
    pub approver_id: Option<Uuid>,
    pub team_id: Option<Uuid>,
    pub status: String,
    pub decided_by: Option<Uuid>,
    pub decided_at: Option<String>,
    pub reason: Option<String>,
}

const RAW_REQUEST_SELECT: &str = "
    SELECT id, request_number, service_id, form_version, title, description,
           reporter_id, project_id, destination_team_id, team_detached, priority, answers,
           source_kind, source_id, decision_status, decision_reason, reviewer_id,
           fulfillment_mode, fulfillment_status, result_item_id, revision, version,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
    FROM work_requests";

pub(crate) fn service_spec(service_id: &str) -> Result<(&'static str, Option<&'static str>)> {
    match service_id {
        "work_request" => Ok(("work_item", None)),
        "purchase_equipment" => Ok(("work_item", Some("Finance approval"))),
        "system_access" => Ok(("work_item", Some("Manager approval"))),
        "time_off" => Ok(("none", Some("Manager approval"))),
        "product_feedback" => Ok(("none", None)),
        "work_approval" => Ok(("none", None)),
        _ => Err(invalid("/serviceId")),
    }
}

pub(crate) async fn fetch_raw(
    conn: &mut PgConnection,
    org_id: Uuid,
    id: Uuid,
) -> Result<RawRequest> {
    let sql = format!("{RAW_REQUEST_SELECT} WHERE org_id = $1 AND id = $2");
    sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)
}

pub(crate) async fn fetch_steps(
    conn: &mut PgConnection,
    org_id: Uuid,
    request_id: Uuid,
) -> Result<Vec<RawStep>> {
    sqlx::query_as(
        "SELECT id, revision, name, approver_id, team_id, status, decided_by,
                to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS decided_at,
                reason
         FROM work_request_steps
         WHERE org_id = $1 AND request_id = $2
         ORDER BY revision ASC, id ASC",
    )
    .bind(org_id)
    .bind(request_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)
}

async fn is_team_member_or_lead(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
    user_id: Uuid,
) -> Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM teams t
            LEFT JOIN team_members tm ON tm.org_id = t.org_id AND tm.team_id = t.id AND tm.user_id = $3
            WHERE t.org_id = $1 AND t.id = $2 AND (t.lead_id = $3 OR tm.user_id IS NOT NULL)
        )",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)
}

async fn work_approval_item_readable(
    conn: &mut PgConnection,
    caller: &Caller,
    request_id: Uuid,
) -> Result<bool> {
    let item_read = access::item_read();
    // Require at least one linked source item and that the caller can read every one of them now.
    let sql = format!(
        "SELECT EXISTS(
             SELECT 1 FROM work_approval_links al
             WHERE al.org_id = $1 AND al.request_id = $5
         ) AND NOT EXISTS(
             SELECT 1 FROM work_approval_links al
             LEFT JOIN tasks w ON w.org_id = al.org_id AND w.id = al.item_id
             LEFT JOIN task_projects p ON p.org_id = w.org_id AND p.id = w.project_id
             WHERE al.org_id = $1 AND al.request_id = $5
               AND (w.id IS NULL OR NOT {item_read})
         )"
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(request_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)
}

async fn can_read_work_approval_request(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &RawRequest,
    steps: &[RawStep],
) -> Result<bool> {
    if !work_approval_item_readable(conn, caller, row.id).await? {
        return Ok(false);
    }
    if row.reporter_id == caller.user_id {
        return Ok(true);
    }
    if caller.is_guest() {
        return Ok(false);
    }
    if let Some(project_id) = row.project_id {
        // Non-member org admins NEVER see private project requests.
        let Ok(proj) = project_access(conn, caller, project_id).await else {
            return Ok(false);
        };
        if proj.is_manager || steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
            return Ok(true);
        }
        for step in steps {
            if let Some(tid) = step.team_id
                && is_team_lead(conn, caller.org_id, tid, caller.user_id).await?
            {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    // Work-backed approval steps never inherit destination-team or any-team-lead visibility.
    if caller.is_org_admin() || steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
        return Ok(true);
    }
    for step in steps {
        if let Some(tid) = step.team_id
            && is_team_lead(conn, caller.org_id, tid, caller.user_id).await?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) async fn can_read_request(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &RawRequest,
    steps: &[RawStep],
) -> Result<bool> {
    if row.service_id == "work_approval" {
        return can_read_work_approval_request(conn, caller, row, steps).await;
    }
    if row.reporter_id == caller.user_id {
        return Ok(true);
    }
    if caller.is_guest() {
        return Ok(false);
    }
    if row.service_id == "product_feedback" {
        let Some(product_id) = row
            .answers
            .get("productId")
            .and_then(|v| v.as_str())
            .and_then(|v| Uuid::parse_str(v).ok())
        else {
            return Ok(false);
        };
        if !crate::catalog::can_read_product(&mut *conn, caller, product_id).await? {
            return Ok(false);
        }
    }
    if let Some(project_id) = row.project_id {
        // Non-member org admins NEVER see private project requests.
        let Ok(proj) = project_access(conn, caller, project_id).await else {
            return Ok(false);
        };
        if proj.is_manager || steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
            return Ok(true);
        }
        if let Some(team_id) = row.destination_team_id
            && is_team_member_or_lead(conn, caller.org_id, team_id, caller.user_id).await?
        {
            return Ok(true);
        }
        for step in steps {
            if let Some(tid) = step.team_id
                && is_team_member_or_lead(conn, caller.org_id, tid, caller.user_id).await?
            {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    if caller.is_org_admin() || steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
        return Ok(true);
    }
    if let Some(team_id) = row.destination_team_id {
        if is_team_member_or_lead(conn, caller.org_id, team_id, caller.user_id).await? {
            return Ok(true);
        }
    } else if !row.team_detached && leads_any_team(conn, caller.org_id, caller.user_id).await? {
        return Ok(true);
    }
    for step in steps {
        if let Some(tid) = step.team_id
            && is_team_member_or_lead(conn, caller.org_id, tid, caller.user_id).await?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) async fn request_readable(
    conn: &mut PgConnection,
    caller: &Caller,
    request_id: Uuid,
) -> Result<bool> {
    let sql = format!("{RAW_REQUEST_SELECT} WHERE org_id = $1 AND id = $2");
    let row: Option<RawRequest> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(request_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
    let Some(row) = row else {
        return Ok(false);
    };
    let steps = fetch_steps(conn, caller.org_id, request_id).await?;
    can_read_request(conn, caller, &row, &steps).await
}

pub(crate) async fn can_triage_request(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &RawRequest,
    steps: &[RawStep],
) -> Result<()> {
    if !can_read_request(conn, caller, row, steps).await? {
        return Err(missing());
    }
    if caller.is_guest() {
        return Err(denied());
    }
    if let Some(project_id) = row.project_id {
        let proj = project_access(conn, caller, project_id).await?;
        if !proj.is_manager {
            return Err(denied());
        }
        return Ok(());
    }
    if let Some(team_id) = row.destination_team_id {
        if caller.is_org_admin()
            || is_team_lead(conn, caller.org_id, team_id, caller.user_id).await?
        {
            return Ok(());
        }
        return Err(denied());
    }
    if caller.is_org_admin()
        || (!row.team_detached && leads_any_team(conn, caller.org_id, caller.user_id).await?)
    {
        return Ok(());
    }
    Err(denied())
}

pub(crate) async fn can_decide_step(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &RawRequest,
    steps: &[RawStep],
    step: &RawStep,
) -> Result<()> {
    if !can_read_request(conn, caller, row, steps).await? {
        return Err(missing());
    }
    // Formal approval steps never allow self-approval.
    if row.reporter_id == caller.user_id || caller.is_guest() {
        return Err(denied());
    }
    if let Some(project_id) = row.project_id {
        let _ = project_access(conn, caller, project_id).await?;
    }
    if let Some(approver_id) = step.approver_id {
        if approver_id != caller.user_id {
            return Err(denied());
        }
        return Ok(());
    }
    if let Some(team_id) = step.team_id {
        if caller.is_org_admin()
            || is_team_lead(conn, caller.org_id, team_id, caller.user_id).await?
        {
            return Ok(());
        }
        return Err(denied());
    }
    // A step without a team or named approver can only be decided by an org admin.
    if caller.is_org_admin() {
        return Ok(());
    }
    Err(denied())
}

pub(crate) async fn can_fulfill_request(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &RawRequest,
    steps: &[RawStep],
) -> Result<()> {
    if !can_read_request(conn, caller, row, steps).await? {
        return Err(missing());
    }
    if caller.is_guest() {
        return Err(denied());
    }
    if let Some(project_id) = row.project_id {
        let proj = project_access(conn, caller, project_id).await?;
        if proj.is_manager || steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
            return Ok(());
        }
        return Err(denied());
    }
    if caller.is_org_admin() || steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
        return Ok(());
    }
    if let Some(team_id) = row.destination_team_id
        && is_team_lead(conn, caller.org_id, team_id, caller.user_id).await?
    {
        return Ok(());
    }
    if row.destination_team_id.is_none()
        && !row.team_detached
        && leads_any_team(conn, caller.org_id, caller.user_id).await?
    {
        return Ok(());
    }
    Err(denied())
}

/// Builds a viewer-safe response, redacting private project and inaccessible result item metadata.
pub(crate) async fn hydrate(
    conn: &mut PgConnection,
    caller: &Caller,
    row: RawRequest,
    steps: Vec<RawStep>,
) -> Result<WorkRequest> {
    let visible_project_id = match row.project_id {
        Some(pid) if project_access(conn, caller, pid).await.is_ok() => Some(pid.to_string()),
        _ => None,
    };
    let (result_item_id, result_item_key, has_result_access) = match row.result_item_id {
        Some(item_id) if access::item(conn, caller, item_id, false).await.is_ok() => {
            let key: Option<String> =
                sqlx::query_scalar("SELECT key FROM tasks WHERE org_id = $1 AND id = $2")
                    .bind(caller.org_id)
                    .bind(item_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db)?;
            (Some(item_id.to_string()), key, true)
        }
        _ => (None, None, false),
    };
    let fulfillment_step_id: Option<String> = sqlx::query_scalar(
        "SELECT fulfillment_step_id::text FROM work_request_fulfillments
         WHERE org_id = $1 AND request_id = $2",
    )
    .bind(caller.org_id)
    .bind(row.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    let answers = if row.service_id == "product_feedback" {
        super::product_feedback::redact_answers(conn, caller, row.answers).await?
    } else {
        row.answers
    };

    Ok(WorkRequest {
        id: row.id.to_string(),
        request_number: row.request_number,
        service_id: row.service_id,
        form_version: row.form_version,
        title: row.title,
        description: row.description,
        reporter_id: row.reporter_id.to_string(),
        project_id: visible_project_id,
        destination_team_id: row.destination_team_id.map(|v| v.to_string()),
        priority: row.priority,
        answers,
        source_kind: row.source_kind,
        source_id: row.source_id,
        decision_status: row.decision_status,
        decision_reason: row.decision_reason,
        reviewer_id: row.reviewer_id.map(|v| v.to_string()),
        fulfillment_mode: row.fulfillment_mode,
        fulfillment_status: row.fulfillment_status,
        fulfillment_step_id,
        result_item_id,
        result_item_key,
        has_result_access,
        revision: row.revision,
        version: row.version,
        steps: steps
            .into_iter()
            .map(|s| RequestStep {
                id: s.id.to_string(),
                revision: s.revision,
                name: s.name,
                approver_id: s.approver_id.map(|v| v.to_string()),
                team_id: s.team_id.map(|v| v.to_string()),
                status: s.status,
                decided_by: s.decided_by.map(|v| v.to_string()),
                decided_at: s.decided_at,
                reason: s.reason,
            })
            .collect(),
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

pub(crate) async fn validate_assignee_for_target(
    conn: &mut PgConnection,
    org_id: Uuid,
    assignee_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<()> {
    if !access::active(conn, org_id, assignee_id).await? {
        return Err(invalid("/assigneeId"));
    }
    if let Some(pid) = project_id
        && !user_can_read_project(conn, org_id, assignee_id, pid).await?
    {
        return Err(invalid("/assigneeId"));
    }
    Ok(())
}

pub async fn list_requests(
    pool: &PgPool,
    caller: &Caller,
    query: RequestListQuery,
    force_work_only: bool,
) -> Result<Page<WorkRequest>> {
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (cursor, limit) = page.bounds()?;
    if let Some(ref queue) = query.queue
        && !matches!(queue.as_str(), "inbox" | "team" | "approvals" | "submitted")
    {
        return Err(invalid("queue"));
    }
    let service_filter = if force_work_only {
        Some("work_request".to_owned())
    } else if let Some(ref sid) = query.service_id {
        let _ = service_spec(sid)?;
        Some(sid.clone())
    } else {
        None
    };
    let project_filter = query
        .project_id
        .as_deref()
        .map(|v| parse_id(v, "projectId"))
        .transpose()?;
    let team_filter = query
        .team_id
        .as_deref()
        .map(|v| parse_id(v, "teamId"))
        .transpose()?;

    let mut tx = begin(pool, caller, false).await?;
    if let Some(pid) = project_filter {
        let _ = project_access(&mut tx, caller, pid).await?;
    }
    let sql = format!(
        "{RAW_REQUEST_SELECT}
         WHERE org_id = $1 AND id > $2
           AND ($3::text IS NULL OR service_id = $3)
           AND ($4::uuid IS NULL OR project_id = $4)
           AND ($5::uuid IS NULL OR destination_team_id = $5)
         ORDER BY id ASC"
    );
    let rows: Vec<RawRequest> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(cursor)
        .bind(service_filter)
        .bind(project_filter)
        .bind(team_filter)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let mut visible = Vec::new();
    let max_take = usize::try_from(limit + 1).unwrap_or(51);
    for row in rows {
        let steps = fetch_steps(&mut tx, caller.org_id, row.id).await?;
        if !can_read_request(&mut tx, caller, &row, &steps).await? {
            continue;
        }
        let matches_queue = match query.queue.as_deref() {
            None => true,
            Some("submitted") => row.reporter_id == caller.user_id,
            Some("team") => row.service_id == "work_request" && row.decision_status == "pending",
            Some("approvals") => {
                let mut pending_for_caller = false;
                for step in steps
                    .iter()
                    .filter(|s| s.revision == row.revision && s.status == "pending")
                {
                    if can_decide_step(&mut tx, caller, &row, &steps, step)
                        .await
                        .is_ok()
                    {
                        pending_for_caller = true;
                        break;
                    }
                }
                pending_for_caller
            }
            Some("inbox") => {
                let mut actionable = row.service_id == "work_request"
                    && row.decision_status == "pending"
                    && can_triage_request(&mut tx, caller, &row, &steps)
                        .await
                        .is_ok();
                if !actionable {
                    for step in steps
                        .iter()
                        .filter(|s| s.revision == row.revision && s.status == "pending")
                    {
                        if can_decide_step(&mut tx, caller, &row, &steps, step)
                            .await
                            .is_ok()
                        {
                            actionable = true;
                            break;
                        }
                    }
                }
                actionable
            }
            Some(_) => false,
        };
        if !matches_queue {
            continue;
        }
        visible.push(hydrate(&mut tx, caller, row, steps).await?);
        if visible.len() >= max_take {
            break;
        }
    }
    Ok(Page::new(visible, limit, |r| r.id.clone()))
}

pub async fn get_request(pool: &PgPool, caller: &Caller, id: Uuid) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, false).await?;
    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    if !can_read_request(&mut tx, caller, &row, &steps).await? {
        return Err(missing());
    }
    hydrate(&mut tx, caller, row, steps).await
}

pub async fn create_work_request(
    pool: &PgPool,
    caller: &Caller,
    key: &str,
    input: NewWorkRequest,
) -> Result<WorkRequest> {
    let body = NewServiceRequest {
        service_id: "work_request".to_owned(),
        form_version: Some(1),
        title: input.title,
        description: Some(input.description),
        answers: Some(serde_json::json!({})),
        project_id: input.project_id,
        destination_team_id: input.destination_team_id,
        priority: input.priority,
        source_kind: input.source_kind,
        source_id: input.source_id,
        approvers: None,
    };
    create_service_request_with_route(pool, caller, "/work-requests", key, body).await
}

pub async fn create_service_request(
    pool: &PgPool,
    caller: &Caller,
    key: &str,
    input: NewServiceRequest,
) -> Result<WorkRequest> {
    create_service_request_with_route(pool, caller, "/requests", key, input).await
}

async fn create_service_request_with_route(
    pool: &PgPool,
    caller: &Caller,
    route: &str,
    key: &str,
    input: NewServiceRequest,
) -> Result<WorkRequest> {
    if input.service_id == "product_feedback" {
        return super::product_feedback::create_product_feedback(pool, caller, route, key, input)
            .await;
    }
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    if input.service_id == "work_approval" {
        return Err(invalid("/serviceId"));
    }
    let receipt = Receipt::new(caller, route, key, &input)?;
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        let saved_id = parse_id(&saved.id, "id")?;
        let row = fetch_raw(&mut tx, caller.org_id, saved_id).await?;
        let steps = fetch_steps(&mut tx, caller.org_id, saved_id).await?;
        if !can_read_request(&mut tx, caller, &row, &steps).await? {
            return Err(missing());
        }
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
    }

    let (fulfillment_mode, default_step) = service_spec(&input.service_id)?;
    let form_version = input.form_version.unwrap_or(1);
    if form_version < 1 {
        return Err(invalid("/formVersion"));
    }
    let title = validate_text(&input.title, "/title", 1, 160)?;
    let description = input.description.unwrap_or_default();
    if description.chars().count() > 4000 {
        return Err(invalid("/description"));
    }
    let priority = match input.priority.as_deref() {
        Some(p) => validate_priority(p, "/priority")?,
        None => "medium".to_owned(),
    };
    let answers = input.answers.unwrap_or_else(|| serde_json::json!({}));
    if !answers.is_object() {
        return Err(invalid("/answers"));
    }
    if let Some(ref sk) = input.source_kind
        && !matches!(
            sk.as_str(),
            "work" | "chat" | "meeting" | "docs" | "mail" | "form"
        )
    {
        return Err(invalid("/sourceKind"));
    }
    let source_id = input
        .source_id
        .as_deref()
        .map(|s| validate_text(s, "/sourceId", 1, 160))
        .transpose()?;
    if input.source_kind.is_some() != source_id.is_some() {
        return Err(invalid("/sourceId"));
    }

    let project_id = input
        .project_id
        .as_deref()
        .map(|s| parse_id(s, "/projectId"))
        .transpose()?;
    if let Some(pid) = project_id {
        let proj = project_access(&mut tx, caller, pid).await?;
        if proj.state != "active" {
            return Err(conflict());
        }
    }
    let team_id = input
        .destination_team_id
        .as_deref()
        .map(|s| parse_id(s, "/destinationTeamId"))
        .transpose()?;
    if let Some(tid) = team_id
        && !team_exists(&mut tx, caller.org_id, tid).await?
    {
        return Err(missing());
    }

    let mut validated_steps: Vec<(String, Option<Uuid>, Option<Uuid>)> = Vec::new();
    if let Some(approvers) = input.approvers {
        if approvers.len() > 20 {
            return Err(invalid("/approvers"));
        }
        for step in approvers {
            let step_name = validate_text(&step.name, "/approvers/name", 1, 120)?;
            let approver_id = step
                .approver_id
                .as_deref()
                .map(|s| parse_id(s, "/approvers/approverId"))
                .transpose()?;
            if let Some(aid) = approver_id {
                if !access::active(&mut tx, caller.org_id, aid).await? {
                    return Err(invalid("/approvers/approverId"));
                }
                if let Some(pid) = project_id
                    && !user_can_read_project(&mut tx, caller.org_id, aid, pid).await?
                {
                    return Err(invalid("/approvers/approverId"));
                }
            }
            let step_team = step
                .team_id
                .as_deref()
                .map(|s| parse_id(s, "/approvers/teamId"))
                .transpose()?;
            if let Some(stid) = step_team
                && !team_exists(&mut tx, caller.org_id, stid).await?
            {
                return Err(missing());
            }
            validated_steps.push((step_name, approver_id, step_team));
        }
    } else if let Some(step_name) = default_step {
        validated_steps.push((step_name.to_owned(), None, team_id));
    }

    let id = Uuid::now_v7();
    let request_number = next_key(&mut tx, caller.org_id, "REQ").await?;
    sqlx::query(
        "INSERT INTO work_requests(
            id, org_id, request_number, service_id, form_version, title, description,
            reporter_id, project_id, destination_team_id, priority, answers,
            source_kind, source_id, fulfillment_mode
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(&request_number)
    .bind(&input.service_id)
    .bind(form_version)
    .bind(&title)
    .bind(&description)
    .bind(caller.user_id)
    .bind(project_id)
    .bind(team_id)
    .bind(&priority)
    .bind(&answers)
    .bind(&input.source_kind)
    .bind(&source_id)
    .bind(fulfillment_mode)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    for (step_name, approver_id, step_team) in validated_steps {
        sqlx::query(
            "INSERT INTO work_request_steps(id, org_id, request_id, revision, name, approver_id, team_id)
             VALUES ($1, $2, $3, 1, $4, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(step_name)
        .bind(approver_id)
        .bind(step_team)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, row, steps).await?;
    caller
        .audit(
            &mut tx,
            "work.request_created",
            "work_request",
            id,
            serde_json::json!({ "serviceId": result.service_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

// Retain the first decision and revision without restoring access to a private destination.
impl WorkRequest {
    pub(super) fn redact_against(mut self, live: Self) -> Self {
        if self.project_id != live.project_id {
            self.project_id = None;
        }
        if self.result_item_id != live.result_item_id || !live.has_result_access {
            self.result_item_id = None;
            self.result_item_key = None;
            self.has_result_access = false;
        }
        self
    }
}
