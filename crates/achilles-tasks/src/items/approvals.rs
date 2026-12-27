//! Approval gates on Work items. Requests owns the decision and revision; Work stores a
//! projection linked through org-scoped composite foreign keys.
use super::{
    access, has_active_blocker, next_key, recompute_epic_category, record_history, validate_title,
};
use crate::{
    Caller, Page, PageQuery, Result, begin, conflict, db, denied, invalid, missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateItemApprovalRequest {
    pub expected_version: i64,
    pub approver_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub step_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemApproval {
    pub id: String,
    pub item_id: String,
    pub request_id: String,
    pub request_number: String,
    pub request_version: i64,
    pub step_id: String,
    pub step_name: String,
    pub approver_id: Option<String>,
    pub revision: i32,
    pub status: String,
    pub decided_by: Option<String>,
    pub decided_at: Option<String>,
    pub reason: Option<String>,
    pub version: i64,
    pub item_version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(sqlx::FromRow)]
struct ApprovalRow {
    id: String,
    item_id: String,
    request_id: String,
    request_number: String,
    request_version: i64,
    step_id: String,
    step_name: String,
    approver_id: Option<String>,
    revision: i32,
    status: String,
    decided_by: Option<String>,
    decided_at: Option<String>,
    reason: Option<String>,
    version: i64,
    item_version: i64,
    created_at: String,
    updated_at: String,
}

impl From<ApprovalRow> for WorkItemApproval {
    fn from(r: ApprovalRow) -> Self {
        Self {
            id: r.id,
            item_id: r.item_id,
            request_id: r.request_id,
            request_number: r.request_number,
            request_version: r.request_version,
            step_id: r.step_id,
            step_name: r.step_name,
            approver_id: r.approver_id,
            revision: r.revision,
            status: r.status,
            decided_by: r.decided_by,
            decided_at: r.decided_at,
            reason: r.reason,
            version: r.version,
            item_version: r.item_version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

fn approval_select() -> String {
    format!(
        "SELECT al.id::text, al.item_id::text, al.request_id::text,
                rq.request_number, rq.version AS request_version,
                al.request_step_id::text AS step_id, st.name AS step_name,
                st.approver_id::text, al.revision, al.status,
                al.decided_by::text,
                to_char(al.decided_at AT TIME ZONE 'UTC', '{TS_FMT}') AS decided_at,
                al.reason, al.version, t.version AS item_version,
                to_char(al.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
                to_char(al.updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
         FROM work_approval_links al
         JOIN work_requests rq ON rq.org_id = al.org_id AND rq.id = al.request_id
         JOIN work_request_steps st ON st.org_id = al.org_id AND st.id = al.request_step_id
         JOIN tasks t ON t.org_id = al.org_id AND t.id = al.item_id"
    )
}

async fn load_approval(
    conn: &mut PgConnection,
    org_id: Uuid,
    id: Uuid,
) -> Result<WorkItemApproval> {
    let sql = format!("{} WHERE al.org_id = $1 AND al.id = $2", approval_select());
    let row: ApprovalRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    Ok(row.into())
}

fn validate_description(raw: &str) -> Result<String> {
    if raw.chars().count() > 4000 {
        return Err(invalid("/description"));
    }
    Ok(raw.to_owned())
}

fn truncate_chars(raw: &str, max: usize) -> String {
    raw.chars().take(max).collect()
}

async fn approver_can_read_item(
    conn: &mut PgConnection,
    org_id: Uuid,
    approver_id: Uuid,
    item_id: Uuid,
) -> Result<bool> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT om.role FROM org_members om
         JOIN users u ON u.id = om.user_id
         WHERE om.org_id = $1 AND om.user_id = $2
           AND om.deactivated_at IS NULL AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(approver_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    let Some(role) = role else {
        return Ok(false);
    };
    if role == "guest" {
        return Ok(false);
    }
    let item_read = access::item_read();
    let sql = format!(
        "SELECT EXISTS(
             SELECT 1 FROM tasks w
             LEFT JOIN task_projects p ON p.org_id = w.org_id AND p.id = w.project_id
             WHERE w.org_id = $1 AND w.id = $5 AND {item_read}
         )"
    );
    sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(approver_id)
        .bind(matches!(role.as_str(), "owner" | "admin"))
        .bind(false)
        .bind(item_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)
}

#[derive(sqlx::FromRow)]
struct ItemApprovalSource {
    version: i64,
    type_key: String,
    project_id: Option<Uuid>,
    team_id: Option<Uuid>,
    priority: String,
    title: String,
    description: String,
    key: String,
    is_archived: bool,
}

/// Requests a decision from Requests → Approvals and links the item to the canonical request step.
pub async fn create_item_approval(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    idempotency_key: &str,
    input: CreateItemApprovalRequest,
) -> Result<WorkItemApproval> {
    let mut tx = begin(pool, caller, true).await?;
    let route = format!("/work-items/{item_id}/approval-requests");
    let receipt = Receipt::new(caller, &route, idempotency_key, &input)?;
    access::item(&mut tx, caller, item_id, false).await?;
    if let Some(saved) = receipt.replay::<WorkItemApproval>(&mut tx).await? {
        let saved_request_id = parse_id(&saved.request_id, "requestId")?;
        if !crate::delivery::requests::request_readable(&mut tx, caller, saved_request_id).await? {
            return Err(missing());
        }
        return Ok(saved);
    }
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, item_id, true).await?;
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }

    // Lock the source item's team FOR KEY SHARE before locking the task row so inserting
    // work_requests with destination_team_id cannot deadlock against concurrent team deletion.
    let pre_team: Option<Uuid> =
        sqlx::query_scalar("SELECT team_id FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .flatten();
    if let Some(tid) = pre_team {
        let _ = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE",
        )
        .bind(caller.org_id)
        .bind(tid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    }

    let source: ItemApprovalSource = sqlx::query_as(
        "SELECT version, type_key, project_id, team_id, priority, title, description, key, is_archived
         FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    if source.is_archived || source.version != input.expected_version || source.type_key == "epic" {
        return Err(conflict());
    }

    let approver_id = parse_id(&input.approver_id, "/approverId")?;
    if approver_id == caller.user_id {
        return Err(invalid("/approverId"));
    }
    if !access::active(&mut tx, caller.org_id, approver_id).await?
        || !approver_can_read_item(&mut tx, caller.org_id, approver_id, item_id).await?
    {
        return Err(invalid("/approverId"));
    }

    let title = match input.title.as_deref() {
        Some(raw) => validate_title(raw, "/title")?,
        None => source.title,
    };
    let description = match input.description.as_deref() {
        Some(raw) => validate_description(raw)?,
        None => truncate_chars(&source.description, 4000),
    };
    let step_name = match input.step_name.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            let len = trimmed.chars().count();
            if !(1..=120).contains(&len) {
                return Err(invalid("/stepName"));
            }
            trimmed.to_owned()
        }
        None => "Approval".to_owned(),
    };

    let request_id = Uuid::now_v7();
    let request_step_id = Uuid::now_v7();
    let link_id = Uuid::now_v7();
    let request_number = next_key(&mut tx, caller.org_id, "REQ").await?;
    let answers = json!({ "workItemId": item_id.to_string(), "workItemKey": source.key });
    sqlx::query(
        "INSERT INTO work_requests(
            id, org_id, request_number, service_id, form_version, title, description,
            reporter_id, project_id, destination_team_id, priority, answers,
            source_kind, source_id, fulfillment_mode
         ) VALUES ($1, $2, $3, 'work_approval', 1, $4, $5, $6, $7, $8, $9, $10,
                   'work', $11, 'none')",
    )
    .bind(request_id)
    .bind(caller.org_id)
    .bind(&request_number)
    .bind(&title)
    .bind(&description)
    .bind(caller.user_id)
    .bind(source.project_id)
    .bind(source.team_id)
    .bind(&source.priority)
    .bind(&answers)
    .bind(item_id.to_string())
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    sqlx::query(
        "INSERT INTO work_request_steps(id, org_id, request_id, revision, name, approver_id)
         VALUES ($1, $2, $3, 1, $4, $5)",
    )
    .bind(request_step_id)
    .bind(caller.org_id)
    .bind(request_id)
    .bind(&step_name)
    .bind(approver_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    sqlx::query(
        "INSERT INTO work_approval_links(
            id, org_id, item_id, request_id, request_step_id, revision, status
         ) VALUES ($1, $2, $3, $4, $5, 1, 'pending')",
    )
    .bind(link_id)
    .bind(caller.org_id)
    .bind(item_id)
    .bind(request_id)
    .bind(request_step_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let updated = sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    let new_version = input.expected_version + 1;
    record_history(
        &mut tx,
        caller.org_id,
        item_id,
        caller.user_id,
        "approval_requested",
        new_version,
        None,
        None,
        json!({ "linkId": link_id, "requestId": request_id, "stepId": request_step_id, "revision": 1 }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.item_approval_requested",
            "work_item",
            item_id,
            json!({
                "linkId": link_id,
                "requestId": request_id,
                "stepId": request_step_id,
                "revision": 1,
                "status": "pending"
            }),
        )
        .await?;
    crate::catalog::emit_event(
        &mut tx,
        caller.org_id,
        "work_item.approval_requested",
        "work_item",
        item_id,
        json!({
            "linkId": link_id,
            "requestId": request_id,
            "stepId": request_step_id,
            "revision": 1,
            "status": "pending",
            "itemVersion": new_version
        }),
    )
    .await?;

    let result = load_approval(&mut tx, caller.org_id, link_id).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Lists approval projections for one readable work item.
pub async fn list_item_approvals(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    page: PageQuery,
) -> Result<Page<WorkItemApproval>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;
    let sql = format!(
        "{} WHERE al.org_id = $1 AND al.item_id = $2 AND al.id > $3
         ORDER BY al.id ASC",
        approval_select()
    );
    let rows: Vec<ApprovalRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(cursor)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    let max_take = usize::try_from(limit + 1).unwrap_or(51);
    let mut visible = Vec::new();
    for row in rows {
        let Ok(request_id) = Uuid::parse_str(&row.request_id) else {
            continue;
        };
        if !crate::delivery::requests::request_readable(&mut tx, caller, request_id).await? {
            continue;
        }
        visible.push(WorkItemApproval::from(row));
        if visible.len() >= max_take {
            break;
        }
    }
    tx.commit().await.map_err(db)?;
    Ok(Page::new(visible, limit, |row| row.id.clone()))
}

fn projection_status(decision: &str) -> &'static str {
    match decision {
        "approved" => "approved",
        "declined" => "declined",
        "changes_requested" => "changes_requested",
        "duplicate" => "declined",
        _ => "pending",
    }
}

fn approval_category(status: &str) -> &'static str {
    match status {
        "approved" => "done",
        "changes_requested" => "in_progress",
        _ => "in_review",
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "projection update carries link, request revision and status fields"
)]
async fn apply_item_projection(
    conn: &mut PgConnection,
    caller: &Caller,
    item_id: Uuid,
    link_id: Uuid,
    request_id: Uuid,
    revision: i32,
    status: &str,
    reason: Option<&str>,
    kind: &str,
) -> Result<()> {
    let (version, type_key, is_archived, parent_id): (i64, String, bool, Option<Uuid>) =
        sqlx::query_as(
            "SELECT version, type_key, is_archived, parent_id
             FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let new_version = version + 1;
    if type_key == "approval" {
        sqlx::query(
            "UPDATE tasks SET category = $3, version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(approval_category(status))
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        if let Some(pid) = parent_id {
            recompute_epic_category(&mut *conn, caller.org_id, pid).await?;
        }
    } else {
        sqlx::query(
            "UPDATE tasks SET version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }

    let (history_event, audit_action, outbox_event) = if kind == "resubmitted" {
        (
            "approval_resubmitted",
            "work.item_approval_resubmitted",
            "work_item.approval_resubmitted",
        )
    } else {
        (
            "approval_decided",
            "work.item_approval_decided",
            "work_item.approval_decided",
        )
    };
    let payload = json!({
        "linkId": link_id,
        "requestId": request_id,
        "revision": revision,
        "status": status,
        "itemVersion": new_version
    });
    record_history(
        conn,
        caller.org_id,
        item_id,
        caller.user_id,
        history_event,
        new_version,
        reason,
        None,
        payload.clone(),
    )
    .await?;
    caller
        .audit(
            conn,
            audit_action,
            "work_item",
            item_id,
            json!({
                "linkId": link_id,
                "requestId": request_id,
                "revision": revision,
                "status": status
            }),
        )
        .await?;
    crate::catalog::emit_event(
        conn,
        caller.org_id,
        outbox_event,
        "work_item",
        item_id,
        payload,
    )
    .await?;

    if status == "approved"
        && !is_archived
        && !has_active_blocker(&mut *conn, caller.org_id, item_id).await?
    {
        crate::catalog::emit_event(
            conn,
            caller.org_id,
            "work_item.ready",
            "work_item",
            item_id,
            json!({
                "itemId": item_id,
                "requestId": request_id,
                "revision": revision,
                "itemVersion": new_version
            }),
        )
        .await?;
    }
    Ok(())
}

#[derive(sqlx::FromRow)]
struct RequestStateRow {
    decision_status: String,
    revision: i32,
    reviewer_id: Option<Uuid>,
    decision_reason: Option<String>,
}

#[derive(sqlx::FromRow)]
struct LinkStateRow {
    id: Uuid,
    item_id: Uuid,
    revision: i32,
    status: String,
    decided_by: Option<Uuid>,
    decided_at: Option<String>,
    reason: Option<String>,
    request_step_id: Uuid,
}

#[derive(sqlx::FromRow)]
struct StepStateRow {
    decided_by: Option<Uuid>,
    decided_at: Option<String>,
    reason: Option<String>,
}

fn sync_links_sql() -> String {
    format!(
        "SELECT id, item_id, revision, status, decided_by,
                to_char(decided_at AT TIME ZONE 'UTC', '{TS_FMT}') AS decided_at, reason,
                request_step_id
         FROM work_approval_links
         WHERE org_id = $1 AND request_id = $2
         ORDER BY id"
    )
}

/// Applies the authoritative decision transaction to linked item projections. Stale revisions
/// never update any link or item.
pub(crate) async fn sync_request_decision(
    conn: &mut PgConnection,
    caller: &Caller,
    request_id: Uuid,
) -> Result<()> {
    let request: Option<RequestStateRow> = sqlx::query_as(
        "SELECT decision_status, revision, reviewer_id, decision_reason
         FROM work_requests WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(request_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    let Some(request) = request else {
        return Ok(());
    };
    let links_sql = sync_links_sql();
    let links: Vec<LinkStateRow> = sqlx::query_as(AssertSqlSafe(links_sql.as_str()))
        .bind(caller.org_id)
        .bind(request_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let target = projection_status(&request.decision_status);
    for link in links {
        // Never let a decision from another revision move this projection.
        if link.revision != request.revision {
            continue;
        }
        let step_sql = format!(
            "SELECT decided_by,
                    to_char(decided_at AT TIME ZONE 'UTC', '{TS_FMT}') AS decided_at, reason
             FROM work_request_steps WHERE org_id = $1 AND id = $2"
        );
        let step: Option<StepStateRow> = sqlx::query_as(AssertSqlSafe(step_sql.as_str()))
            .bind(caller.org_id)
            .bind(link.request_step_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?;
        let (decided_by, decided_at, reason) = if target == "pending" {
            (None, None, None)
        } else {
            let decided_by = step
                .as_ref()
                .and_then(|s| s.decided_by)
                .or(request.reviewer_id);
            let decided_at = step.as_ref().and_then(|s| s.decided_at.clone());
            let reason = if request.decision_reason.is_some() {
                request.decision_reason.clone()
            } else {
                step.as_ref().and_then(|s| s.reason.clone())
            };
            (decided_by, decided_at, reason)
        };
        if link.status == target
            && link.decided_by == decided_by
            && link.decided_at == decided_at
            && link.reason == reason
        {
            continue;
        }
        sqlx::query(
            "UPDATE work_approval_links
             SET status = $3, decided_by = $4, decided_at = $5::text::timestamptz, reason = $6,
                 version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(link.id)
        .bind(target)
        .bind(decided_by)
        .bind(&decided_at)
        .bind(&reason)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        apply_item_projection(
            conn,
            caller,
            link.item_id,
            link.id,
            request_id,
            request.revision,
            target,
            reason.as_deref(),
            "decided",
        )
        .await?;
    }
    Ok(())
}

/// Re-links the projection to the new revision's canonical step after a resubmission.
pub(crate) async fn sync_request_resubmission(
    conn: &mut PgConnection,
    caller: &Caller,
    request_id: Uuid,
    new_revision: i32,
    step_map: &[(Uuid, Uuid)],
    note: &str,
) -> Result<()> {
    for &(old_step_id, new_step_id) in step_map {
        let link: Option<(Uuid, Uuid)> = sqlx::query_as(
            "SELECT id, item_id FROM work_approval_links
             WHERE org_id = $1 AND request_id = $2 AND request_step_id = $3
             FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(request_id)
        .bind(old_step_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
        let Some((link_id, item_id)) = link else {
            continue;
        };
        let updated = sqlx::query(
            "UPDATE work_approval_links
             SET request_step_id = $3, revision = $4, status = 'pending',
                 decided_by = NULL, decided_at = NULL, reason = $5,
                 version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(link_id)
        .bind(new_step_id)
        .bind(new_revision)
        .bind(note)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        if updated.rows_affected() != 1 {
            return Err(conflict());
        }
        apply_item_projection(
            conn,
            caller,
            item_id,
            link_id,
            request_id,
            new_revision,
            "pending",
            Some(note),
            "resubmitted",
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{TS_FMT, sync_links_sql};

    #[test]
    fn sync_links_query_formats_timestamp_pattern() {
        let sql = sync_links_sql();
        assert!(
            !sql.contains("{TS_FMT}"),
            "query must interpolate TS_FMT instead of passing a literal placeholder"
        );
        assert!(sql.contains(TS_FMT));
    }
}
