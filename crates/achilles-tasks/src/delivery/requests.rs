//! Unified Requests intake, multi-step approval decisions, resubmission, and atomic fulfillment.
use super::{
    FulfillmentTaskInput, create_fulfillment_task, is_team_lead, leads_any_team, next_key,
    project_access, team_exists, user_can_read_project, validate_priority, validate_text,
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

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideWorkRequest {
    pub expected_version: i64,
    pub decision: String,
    pub assignee_id: Option<String>,
    pub project_id: Option<String>,
    pub destination_team_id: Option<String>,
    pub priority: Option<String>,
    pub reason: Option<String>,
    pub duplicate_of_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideServiceRequest {
    pub step_id: String,
    pub expected_version: i64,
    pub decision: String,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResubmitRequest {
    pub expected_version: i64,
    pub revision_note: String,
    pub answers: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FulfillRequest {
    pub fulfillment_step_id: String,
    pub assignee_id: String,
    pub project_id: Option<String>,
    pub team_id: Option<String>,
    pub priority: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveRequest {
    pub expected_version: i64,
    pub note: Option<String>,
}

#[derive(sqlx::FromRow)]
struct RawRequest {
    id: Uuid,
    request_number: String,
    service_id: String,
    form_version: i32,
    title: String,
    description: String,
    reporter_id: Uuid,
    project_id: Option<Uuid>,
    destination_team_id: Option<Uuid>,
    priority: String,
    answers: serde_json::Value,
    source_kind: Option<String>,
    source_id: Option<String>,
    decision_status: String,
    decision_reason: Option<String>,
    reviewer_id: Option<Uuid>,
    fulfillment_mode: String,
    fulfillment_status: String,
    result_item_id: Option<Uuid>,
    revision: i32,
    version: i64,
    created_at: String,
    updated_at: String,
}

#[derive(sqlx::FromRow)]
struct RawStep {
    id: Uuid,
    revision: i32,
    name: String,
    approver_id: Option<Uuid>,
    team_id: Option<Uuid>,
    status: String,
    decided_by: Option<Uuid>,
    decided_at: Option<String>,
    reason: Option<String>,
}

const RAW_REQUEST_SELECT: &str = "
    SELECT id, request_number, service_id, form_version, title, description,
           reporter_id, project_id, destination_team_id, priority, answers,
           source_kind, source_id, decision_status, decision_reason, reviewer_id,
           fulfillment_mode, fulfillment_status, result_item_id, revision, version,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
    FROM work_requests";

fn service_spec(service_id: &str) -> Result<(&'static str, Option<&'static str>)> {
    match service_id {
        "work_request" => Ok(("work_item", None)),
        "purchase_equipment" => Ok(("work_item", Some("Finance approval"))),
        "system_access" => Ok(("work_item", Some("Manager approval"))),
        "time_off" => Ok(("none", Some("Manager approval"))),
        "product_feedback" => Ok(("none", None)),
        _ => Err(invalid("/serviceId")),
    }
}

async fn fetch_raw(conn: &mut PgConnection, org_id: Uuid, id: Uuid) -> Result<RawRequest> {
    let sql = format!("{RAW_REQUEST_SELECT} WHERE org_id = $1 AND id = $2");
    sqlx::query_as(&sql)
        .bind(org_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)
}

async fn fetch_steps(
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

async fn can_read_request(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &RawRequest,
    steps: &[RawStep],
) -> Result<bool> {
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
        if proj.is_manager {
            return Ok(true);
        }
        if steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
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
    if caller.is_org_admin() {
        return Ok(true);
    }
    if steps.iter().any(|s| s.approver_id == Some(caller.user_id)) {
        return Ok(true);
    }
    if let Some(team_id) = row.destination_team_id {
        if is_team_member_or_lead(conn, caller.org_id, team_id, caller.user_id).await? {
            return Ok(true);
        }
    } else if leads_any_team(conn, caller.org_id, caller.user_id).await? {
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

async fn can_triage_request(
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
    if caller.is_org_admin() || leads_any_team(conn, caller.org_id, caller.user_id).await? {
        return Ok(());
    }
    Err(denied())
}

async fn can_decide_step(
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
        // Explicit recheck: non-member admin on private project is 404.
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
    can_triage_request(conn, caller, row, steps).await
}

async fn can_fulfill_request(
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
    if leads_any_team(conn, caller.org_id, caller.user_id).await? {
        return Ok(());
    }
    Err(denied())
}

/// Builds a viewer-safe response, redacting private project and inaccessible result item metadata.
async fn hydrate(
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
        answers: row.answers,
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

async fn validate_assignee_for_target(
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
    let rows: Vec<RawRequest> = sqlx::query_as(&sql)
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
            Some("team") => {
                row.service_id == "work_request" && row.decision_status == "pending"
            }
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
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    let receipt = Receipt::new(caller, route, key, &input)?;
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        let saved_id = parse_id(&saved.id, "id")?;
        let row = fetch_raw(&mut tx, caller.org_id, saved_id).await?;
        let steps = fetch_steps(&mut tx, caller.org_id, saved_id).await?;
        if !can_read_request(&mut tx, caller, &row, &steps).await? {
            return Err(missing());
        }
        return hydrate(&mut tx, caller, row, steps).await;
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

/// Triage decision for `/v1/work-requests/{requestId}/decide`: accept, decline, duplicate, reroute.
pub async fn decide_work_request(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    key: &str,
    input: DecideWorkRequest,
) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, true).await?;
    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    can_triage_request(&mut tx, caller, &row, &steps).await?;

    let route = format!("/work-requests/{id}/decide");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return hydrate(&mut tx, caller, row, steps).await;
    }

    if row.service_id != "work_request"
        || row.decision_status != "pending"
        || row.version != input.expected_version
    {
        return Err(conflict());
    }

    match input.decision.as_str() {
        "accept" => {
            let assignee_raw = input
                .assignee_id
                .as_deref()
                .ok_or_else(|| invalid("/assigneeId"))?;
            let assignee_id = parse_id(assignee_raw, "/assigneeId")?;
            let target_project = match input.project_id.as_deref() {
                Some(raw) => Some(parse_id(raw, "/projectId")?),
                None => row.project_id,
            };
            let target_team = match input.destination_team_id.as_deref() {
                Some(raw) => Some(parse_id(raw, "/destinationTeamId")?),
                None => row.destination_team_id,
            };
            let target_priority = match input.priority.as_deref() {
                Some(p) => validate_priority(p, "/priority")?,
                None => row.priority.clone(),
            };
            if let Some(pid) = target_project {
                access::project(&mut tx, caller, pid, true).await?;
            }
            if let Some(tid) = target_team
                && !team_exists(&mut tx, caller.org_id, tid).await?
            {
                return Err(missing());
            }
            validate_assignee_for_target(&mut tx, caller.org_id, assignee_id, target_project)
                .await?;

            // Atomically create the single fulfillment task preserving the original reporter.
            let (task_id, _task_key) = create_fulfillment_task(
                &mut tx,
                FulfillmentTaskInput {
                    org_id: caller.org_id,
                    project_id: target_project,
                    team_id: target_team,
                    assignee_id,
                    reporter_id: row.reporter_id,
                    priority: &target_priority,
                    title: &row.title,
                    description: &row.description,
                },
            )
            .await?;

            let fulfillment_step_id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO work_request_fulfillments(
                    id, org_id, request_id, fulfillment_step_id, status,
                    result_item_id, fulfilled_by, fulfilled_at
                ) VALUES ($1, $2, $3, $4, 'in_progress', $5, $6, now())",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(id)
            .bind(fulfillment_step_id)
            .bind(task_id)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;

            let reason = input
                .reason
                .as_deref()
                .map(|r| validate_text(r, "/reason", 1, 500))
                .transpose()?;
            let updated = sqlx::query(
                "UPDATE work_requests
                 SET project_id = $4, destination_team_id = $5, priority = $6,
                     decision_status = 'approved', decision_reason = $7, reviewer_id = $8,
                     fulfillment_status = 'in_progress', result_item_id = $9,
                     version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3 AND decision_status = 'pending'",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(target_project)
            .bind(target_team)
            .bind(&target_priority)
            .bind(reason)
            .bind(caller.user_id)
            .bind(task_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
            caller
                .audit(
                    &mut tx,
                    "work.request_accepted",
                    "work_request",
                    id,
                    serde_json::json!({ "resultItemId": task_id, "reporterId": row.reporter_id }),
                )
                .await?;
        }
        "decline" => {
            let reason = validate_text(
                input.reason.as_deref().unwrap_or(""),
                "/reason",
                1,
                500,
            )?;
            let updated = sqlx::query(
                "UPDATE work_requests
                 SET decision_status = 'declined', decision_reason = $4, reviewer_id = $5,
                     fulfillment_status = 'cancelled', version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3 AND decision_status = 'pending'",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(&reason)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
            caller
                .audit(
                    &mut tx,
                    "work.request_declined",
                    "work_request",
                    id,
                    serde_json::json!({}),
                )
                .await?;
        }
        "duplicate" => {
            let dup_raw = input
                .duplicate_of_id
                .as_deref()
                .ok_or_else(|| invalid("/duplicateOfId"))?;
            let dup_id = parse_id(dup_raw, "/duplicateOfId")?;
            // Duplicate target must exist and be readable by the deciding reviewer.
            access::item(&mut tx, caller, dup_id, false).await?;
            let reason = input
                .reason
                .as_deref()
                .map(|r| validate_text(r, "/reason", 1, 500))
                .transpose()?;
            let updated = sqlx::query(
                "UPDATE work_requests
                 SET decision_status = 'duplicate', decision_reason = $4, reviewer_id = $5,
                     fulfillment_status = 'resolved', result_item_id = $6,
                     version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3 AND decision_status = 'pending'",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(reason)
            .bind(caller.user_id)
            .bind(dup_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
            caller
                .audit(
                    &mut tx,
                    "work.request_marked_duplicate",
                    "work_request",
                    id,
                    serde_json::json!({ "duplicateOfId": dup_id }),
                )
                .await?;
        }
        "reroute" => {
            let reason = validate_text(
                input.reason.as_deref().unwrap_or(""),
                "/reason",
                1,
                500,
            )?;
            let target_project = input
                .project_id
                .as_deref()
                .map(|s| parse_id(s, "/projectId"))
                .transpose()?;
            let target_team = input
                .destination_team_id
                .as_deref()
                .map(|s| parse_id(s, "/destinationTeamId"))
                .transpose()?;
            if target_project.is_none() && target_team.is_none() {
                return Err(invalid("/destinationTeamId"));
            }
            if let Some(pid) = target_project {
                let proj = project_access(&mut tx, caller, pid).await?;
                if proj.state != "active" {
                    return Err(conflict());
                }
            }
            if let Some(tid) = target_team
                && !team_exists(&mut tx, caller.org_id, tid).await?
            {
                return Err(missing());
            }
            let updated = sqlx::query(
                "UPDATE work_requests
                 SET project_id = $4, destination_team_id = $5, decision_reason = $6,
                     version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3 AND decision_status = 'pending'",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(target_project)
            .bind(target_team)
            .bind(&reason)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
            caller
                .audit(
                    &mut tx,
                    "work.request_rerouted",
                    "work_request",
                    id,
                    serde_json::json!({}),
                )
                .await?;
        }
        _ => return Err(invalid("/decision")),
    }

    let updated_row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let updated_steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, updated_row, updated_steps).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Formal approval decision for `/v1/requests/{requestId}/decisions` (HUB-07, HUB-08, T06).
pub async fn decide_service_request(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    key: &str,
    input: DecideServiceRequest,
) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, true).await?;
    let step_id = parse_id(&input.step_id, "/stepId")?;
    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let step = steps
        .iter()
        .find(|s| s.id == step_id)
        .ok_or_else(missing)?;

    can_decide_step(&mut tx, caller, &row, &steps, step).await?;

    let route = format!("/requests/{id}/decisions");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return hydrate(&mut tx, caller, row, steps).await;
    }

    // Reject stale revision steps, already-decided steps, or stale aggregate versions.
    if row.decision_status != "pending"
        || row.version != input.expected_version
        || step.revision != row.revision
        || step.status != "pending"
    {
        return Err(conflict());
    }

    match input.decision.as_str() {
        "approve" => {
            let reason = input
                .reason
                .as_deref()
                .map(|r| validate_text(r, "/reason", 1, 500))
                .transpose()?;
            sqlx::query(
                "UPDATE work_request_steps
                 SET status = 'approved', decided_by = $3, decided_at = now(), reason = $4, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND status = 'pending'",
            )
            .bind(caller.org_id)
            .bind(step_id)
            .bind(caller.user_id)
            .bind(&reason)
            .execute(&mut *tx)
            .await
            .map_err(db)?;

            let remaining: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM work_request_steps
                 WHERE org_id = $1 AND request_id = $2 AND revision = $3 AND status <> 'approved'",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(row.revision)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;

            let (new_decision, new_fulfillment) = if remaining == 0 {
                if row.fulfillment_mode == "none" {
                    // Time off and product feedback resolve immediately with zero tasks created.
                    ("approved", "resolved")
                } else {
                    let fulfillment_step_id = Uuid::now_v7();
                    sqlx::query(
                        "INSERT INTO work_request_fulfillments(id, org_id, request_id, fulfillment_step_id, status)
                         VALUES ($1, $2, $3, $4, 'pending')
                         ON CONFLICT (org_id, request_id) DO NOTHING",
                    )
                    .bind(Uuid::now_v7())
                    .bind(caller.org_id)
                    .bind(id)
                    .bind(fulfillment_step_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db)?;
                    ("approved", "pending")
                }
            } else {
                ("pending", "not_started")
            };

            sqlx::query(
                "UPDATE work_requests
                 SET decision_status = $4, decision_reason = COALESCE($5, decision_reason),
                     reviewer_id = $6, fulfillment_status = $7,
                     version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(new_decision)
            .bind(&reason)
            .bind(caller.user_id)
            .bind(new_fulfillment)
            .execute(&mut *tx)
            .await
            .map_err(db)?;

            caller
                .audit(
                    &mut tx,
                    "work.request_step_approved",
                    "work_request",
                    id,
                    serde_json::json!({ "stepId": step_id, "decisionStatus": new_decision, "fulfillmentStatus": new_fulfillment }),
                )
                .await?;
        }
        "decline" => {
            let reason = validate_text(
                input.reason.as_deref().unwrap_or(""),
                "/reason",
                1,
                500,
            )?;
            sqlx::query(
                "UPDATE work_request_steps
                 SET status = 'declined', decided_by = $3, decided_at = now(), reason = $4, updated_at = now()
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(step_id)
            .bind(caller.user_id)
            .bind(&reason)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            sqlx::query(
                "UPDATE work_requests
                 SET decision_status = 'declined', decision_reason = $4, reviewer_id = $5,
                     fulfillment_status = 'cancelled', version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(&reason)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            caller
                .audit(
                    &mut tx,
                    "work.request_step_declined",
                    "work_request",
                    id,
                    serde_json::json!({ "stepId": step_id }),
                )
                .await?;
        }
        "request_changes" => {
            let reason = validate_text(
                input.reason.as_deref().unwrap_or(""),
                "/reason",
                1,
                500,
            )?;
            sqlx::query(
                "UPDATE work_request_steps
                 SET status = 'changes_requested', decided_by = $3, decided_at = now(), reason = $4, updated_at = now()
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(step_id)
            .bind(caller.user_id)
            .bind(&reason)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            sqlx::query(
                "UPDATE work_requests
                 SET decision_status = 'changes_requested', decision_reason = $4, reviewer_id = $5,
                     fulfillment_status = 'halted', version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND id = $2 AND version = $3",
            )
            .bind(caller.org_id)
            .bind(id)
            .bind(input.expected_version)
            .bind(&reason)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            caller
                .audit(
                    &mut tx,
                    "work.request_changes_requested",
                    "work_request",
                    id,
                    serde_json::json!({ "stepId": step_id }),
                )
                .await?;
        }
        _ => return Err(invalid("/decision")),
    }

    let updated_row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let updated_steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, updated_row, updated_steps).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Reporter resubmits a changes-requested request, advancing revision and invalidating older steps.
pub async fn resubmit_request(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    key: &str,
    input: ResubmitRequest,
) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, true).await?;
    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    if !can_read_request(&mut tx, caller, &row, &steps).await? {
        return Err(missing());
    }
    if row.reporter_id != caller.user_id {
        return Err(denied());
    }

    let route = format!("/requests/{id}/resubmit");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return hydrate(&mut tx, caller, row, steps).await;
    }

    if row.decision_status != "changes_requested" || row.version != input.expected_version {
        return Err(conflict());
    }
    let note = validate_text(&input.revision_note, "/revisionNote", 1, 500)?;
    let answers = match input.answers {
        Some(v) => {
            if !v.is_object() {
                return Err(invalid("/answers"));
            }
            v
        }
        None => row.answers.clone(),
    };
    let next_revision = row.revision + 1;
    sqlx::query(
        "UPDATE work_requests
         SET answers = $4, decision_status = 'pending', decision_reason = $5,
             fulfillment_status = 'not_started', revision = $6,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(input.expected_version)
    .bind(&answers)
    .bind(&note)
    .bind(next_revision)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    // Recreate fresh pending steps for the new revision while keeping prior revision history intact.
    for prev in steps.iter().filter(|s| s.revision == row.revision) {
        sqlx::query(
            "INSERT INTO work_request_steps(id, org_id, request_id, revision, name, approver_id, team_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(next_revision)
        .bind(&prev.name)
        .bind(prev.approver_id)
        .bind(prev.team_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let updated_row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let updated_steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, updated_row, updated_steps).await?;
    caller
        .audit(
            &mut tx,
            "work.request_resubmitted",
            "work_request",
            id,
            serde_json::json!({ "revision": next_revision }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Atomically executes or idempotently retries fulfillment for an approved `work_item` request.
pub async fn fulfill_request(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    key: &str,
    input: FulfillRequest,
) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, true).await?;
    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    can_fulfill_request(&mut tx, caller, &row, &steps).await?;

    let route = format!("/requests/{id}/fulfill");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return hydrate(&mut tx, caller, row, steps).await;
    }

    if row.decision_status != "approved" || row.fulfillment_mode != "work_item" {
        return Err(conflict());
    }
    let fulfillment_step_id = parse_id(&input.fulfillment_step_id, "/fulfillmentStepId")?;
    let existing: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, result_item_id FROM work_request_fulfillments
         WHERE org_id = $1 AND request_id = $2 AND fulfillment_step_id = $3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(fulfillment_step_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (fulfillment_id, existing_item_id) = existing.ok_or_else(conflict)?;

    // Deduplicate by (org_id, request_id, fulfillment_step_id) even across new idempotency keys.
    if existing_item_id.is_some() {
        let result = hydrate(&mut tx, caller, row, steps).await?;
        receipt.save(&mut tx, &result).await?;
        tx.commit().await.map_err(db)?;
        return Ok(result);
    }

    let assignee_id = parse_id(&input.assignee_id, "/assigneeId")?;
    let target_project = match input.project_id.as_deref() {
        Some(raw) => Some(parse_id(raw, "/projectId")?),
        None => row.project_id,
    };
    let target_team = match input.team_id.as_deref() {
        Some(raw) => Some(parse_id(raw, "/teamId")?),
        None => row.destination_team_id,
    };
    let target_priority = match input.priority.as_deref() {
        Some(p) => validate_priority(p, "/priority")?,
        None => row.priority.clone(),
    };
    if let Some(pid) = target_project {
        access::project(&mut tx, caller, pid, true).await?;
    }
    if let Some(tid) = target_team
        && !team_exists(&mut tx, caller.org_id, tid).await?
    {
        return Err(missing());
    }
    validate_assignee_for_target(&mut tx, caller.org_id, assignee_id, target_project).await?;

    let (task_id, _task_key) = create_fulfillment_task(
        &mut tx,
        FulfillmentTaskInput {
            org_id: caller.org_id,
            project_id: target_project,
            team_id: target_team,
            assignee_id,
            reporter_id: row.reporter_id,
            priority: &target_priority,
            title: &row.title,
            description: &row.description,
        },
    )
    .await?;

    sqlx::query(
        "UPDATE work_request_fulfillments
         SET status = 'in_progress', result_item_id = $3, fulfilled_by = $4,
             fulfilled_at = now(), updated_at = now()
         WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(fulfillment_id)
    .bind(task_id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    sqlx::query(
        "UPDATE work_requests
         SET project_id = $3, destination_team_id = $4, priority = $5,
             fulfillment_status = 'in_progress', result_item_id = $6,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(target_project)
    .bind(target_team)
    .bind(&target_priority)
    .bind(task_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let updated_row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let updated_steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, updated_row, updated_steps).await?;
    caller
        .audit(
            &mut tx,
            "work.request_fulfilled",
            "work_request",
            id,
            serde_json::json!({ "fulfillmentStepId": fulfillment_step_id, "resultItemId": task_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Confirms fulfillment resolution for an in-progress approved request.
pub async fn resolve_request(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    key: &str,
    input: ResolveRequest,
) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, true).await?;
    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    can_fulfill_request(&mut tx, caller, &row, &steps).await?;

    let route = format!("/requests/{id}/resolve");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(_saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return hydrate(&mut tx, caller, row, steps).await;
    }

    if row.decision_status != "approved"
        || row.fulfillment_status != "in_progress"
        || row.version != input.expected_version
    {
        return Err(conflict());
    }
    let note = match input.note.as_deref() {
        Some(n) => validate_text(n, "/note", 1, 500)?,
        None => String::new(),
    };
    sqlx::query(
        "UPDATE work_request_fulfillments
         SET status = 'resolved', resolved_by = $3, resolved_at = now(), note = $4, updated_at = now()
         WHERE org_id = $1 AND request_id = $2",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(caller.user_id)
    .bind(&note)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    sqlx::query(
        "UPDATE work_requests
         SET fulfillment_status = 'resolved', version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let updated_row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let updated_steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, updated_row, updated_steps).await?;
    caller
        .audit(
            &mut tx,
            "work.request_resolved",
            "work_request",
            id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
