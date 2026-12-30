//! Request triage decisions, multi-step approval decisions, resubmission, and atomic fulfillment.
use super::{
    FulfillmentTaskInput, create_fulfillment_task, project_access,
    requests::{
        WorkRequest, can_decide_step, can_fulfill_request, can_read_request, can_triage_request,
        fetch_raw, fetch_steps, hydrate, validate_assignee_for_target,
    },
    team_exists, validate_priority, validate_text,
};
use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid, missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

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
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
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

            let (task_id, _task_key) = create_fulfillment_task(
                &mut tx,
                FulfillmentTaskInput {
                    org_id: caller.org_id,
                    actor_id: caller.user_id,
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
                "INSERT INTO work_request_fulfillments(
                    id, org_id, request_id, fulfillment_step_id, status,
                    result_item_id, fulfilled_by, fulfilled_at
                ) VALUES ($1, $2, $3, $4, 'in_progress', $5, $6, now())",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(id)
            .bind(Uuid::now_v7())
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
                 SET project_id = $4, destination_team_id = $5,
                     team_detached = CASE WHEN $5::uuid IS NOT NULL THEN false ELSE team_detached END,
                     priority = $6,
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
            let reason = validate_text(input.reason.as_deref().unwrap_or(""), "/reason", 1, 500)?;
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
            let reason = validate_text(input.reason.as_deref().unwrap_or(""), "/reason", 1, 500)?;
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
                 SET project_id = $4, destination_team_id = $5,
                     team_detached = CASE WHEN $5::uuid IS NOT NULL THEN false ELSE team_detached END,
                     decision_reason = $6,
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
    let step = steps.iter().find(|s| s.id == step_id).ok_or_else(missing)?;

    can_decide_step(&mut tx, caller, &row, &steps, step).await?;

    let route = format!("/requests/{id}/decisions");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
    }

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
                    ("approved", "resolved")
                } else {
                    sqlx::query(
                        "INSERT INTO work_request_fulfillments(id, org_id, request_id, fulfillment_step_id, status)
                         VALUES ($1, $2, $3, $4, 'pending')
                         ON CONFLICT (org_id, request_id) DO NOTHING",
                    )
                    .bind(Uuid::now_v7())
                    .bind(caller.org_id)
                    .bind(id)
                    .bind(Uuid::now_v7())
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
                    serde_json::json!({
                        "stepId": step_id,
                        "decisionStatus": new_decision,
                        "fulfillmentStatus": new_fulfillment
                    }),
                )
                .await?;
        }
        "decline" => {
            let reason = validate_text(input.reason.as_deref().unwrap_or(""), "/reason", 1, 500)?;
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
            let reason = validate_text(input.reason.as_deref().unwrap_or(""), "/reason", 1, 500)?;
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

    crate::items::approvals::sync_request_decision(&mut tx, caller, id).await?;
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
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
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
    // Lock referenced step teams FOR KEY SHARE in canonical order before writing work_requests
    // so concurrent team deletion (teams -> work_requests/work_request_steps) cannot deadlock.
    let mut step_teams: Vec<Uuid> = steps
        .iter()
        .filter(|s| s.revision == row.revision)
        .filter_map(|s| s.team_id)
        .collect();
    step_teams.sort_unstable();
    step_teams.dedup();
    for tid in step_teams {
        let _ = team_exists(&mut tx, caller.org_id, tid).await?;
    }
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

    let mut step_map = Vec::new();
    for prev in steps.iter().filter(|s| s.revision == row.revision) {
        let new_step_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO work_request_steps(id, org_id, request_id, revision, name, approver_id, team_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(new_step_id)
        .bind(caller.org_id)
        .bind(id)
        .bind(next_revision)
        .bind(&prev.name)
        .bind(prev.approver_id)
        .bind(prev.team_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        step_map.push((prev.id, new_step_id));
    }
    crate::items::approvals::sync_request_resubmission(
        &mut tx,
        caller,
        id,
        next_revision,
        &step_map,
        &note,
    )
    .await?;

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
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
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
            actor_id: caller.user_id,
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
         SET project_id = $3, destination_team_id = $4,
             team_detached = CASE WHEN $4::uuid IS NOT NULL THEN false ELSE team_detached END,
             priority = $5,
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
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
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
