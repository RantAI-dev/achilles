//! Atomic captures: creates a work item from a source resource and records origin/deduplication.
use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid,
    items::{
        assignee_checked, feature_checked, item_depth, next_key, product_checked, record_history,
        team_exists, validate_date, validate_date_range, validate_labels, validate_priority,
        validate_title, validate_type_key,
    },
    parse_id,
    receipt::Receipt,
    resources::{ResourceRef, links::emit_event},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgPool, types::Json};
use uuid::Uuid;

fn default_priority() -> String {
    "medium".to_owned()
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureDraft {
    pub title: String,
    pub type_key: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub assignee_id: Option<String>,
    #[serde(default = "default_priority")]
    pub priority: String,
    #[serde(default)]
    pub start_on: Option<String>,
    #[serde(default)]
    pub due_on: Option<String>,
    #[serde(default)]
    pub publish_on: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub acceptance: String,
    #[serde(default)]
    pub product_ids: Vec<String>,
    #[serde(default)]
    pub feature_ids: Vec<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    #[schema(value_type = Object)]
    pub field_values: Map<String, Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureInput {
    pub capture_id: String,
    pub source: ResourceRef,
    pub target_kind: String,
    pub draft: CaptureDraft,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    pub target_kind: String,
    pub target_id: String,
    pub key: String,
    pub title: String,
    pub version: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOutcome {
    pub result: CaptureResult,
    pub created: bool,
}

async fn descriptor_for_item(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    item_id: Uuid,
) -> Result<CaptureResult> {
    access::item(conn, caller, item_id, false).await?;
    let (key, title, version): (String, String, i64) =
        sqlx::query_as("SELECT key, title, version FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?
            .ok_or_else(crate::missing)?;
    Ok(CaptureResult {
        target_kind: "work_item".to_owned(),
        target_id: item_id.to_string(),
        key,
        title,
        version,
    })
}

async fn find_capture_target(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    capture_id: Uuid,
) -> Result<Option<Uuid>> {
    let target: Option<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM work_captures
         WHERE org_id = $1 AND capture_id = $2 AND target_kind = 'work_item'",
    )
    .bind(caller.org_id)
    .bind(capture_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    Ok(target)
}

async fn find_meeting_action_target(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    source: &ResourceRef,
) -> Result<Option<Uuid>> {
    if source.source_module != "meetings"
        || source.resource_type != "meeting"
        || source.part_type.as_deref() != Some("action_item")
    {
        return Ok(None);
    }
    let Some(part_id) = source.part_id.as_deref() else {
        return Ok(None);
    };
    let target: Option<Uuid> = sqlx::query_scalar(
        "SELECT target_id FROM work_captures
         WHERE org_id = $1 AND source_module = 'meetings' AND resource_type = 'meeting'
           AND resource_id = $2 AND part_type = 'action_item' AND part_id = $3
         LIMIT 1",
    )
    .bind(caller.org_id)
    .bind(&source.resource_id)
    .bind(part_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    Ok(target)
}

async fn resolve_project_prefix(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    project_id: Uuid,
) -> Result<String> {
    let sql = format!(
        "SELECT p.key, p.state FROM task_projects p
         WHERE p.org_id = $1 AND p.id = $5 AND {}",
        access::PROJECT_READ
    );
    let row: Option<(String, String)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(project_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
    match row {
        Some((key, state)) => {
            if state != "active" {
                return Err(conflict());
            }
            Ok(key)
        }
        None => {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM task_projects WHERE org_id = $1 AND id = $2)",
            )
            .bind(caller.org_id)
            .bind(project_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db)?;
            if exists {
                Err(denied())
            } else {
                Err(crate::missing())
            }
        }
    }
}

fn dedup_uuids(values: &[String], field: &str) -> Result<Vec<Uuid>> {
    if values.len() > 200 {
        return Err(invalid(field));
    }
    let mut out = Vec::with_capacity(values.len());
    for raw in values {
        let id = parse_id(raw, field)?;
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// Captures a work item from a source with origin link, dedupe and idempotent replay.
pub async fn capture(
    pool: &PgPool,
    caller: &Caller,
    idempotency_key: &str,
    input: CaptureInput,
) -> Result<CaptureOutcome> {
    let capture_id = parse_id(&input.capture_id, "/captureId")?;
    if input.target_kind != "work_item" {
        return Err(invalid("/targetKind"));
    }
    let mut input = input;
    let source = input.source.clone().validate("/source")?;
    input.source = source.clone();
    let receipt = Receipt::new(caller, "/work-captures", idempotency_key, &input)?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(saved) = receipt.replay::<CaptureOutcome>(&mut tx).await? {
        let target = parse_id(&saved.result.target_id, "targetId")?;
        access::item(&mut tx, caller, target, false).await?;
        return Ok(saved);
    }
    if caller.is_guest() {
        return Err(denied());
    }

    if let Some(target) = find_capture_target(&mut tx, caller, capture_id).await? {
        let outcome = CaptureOutcome {
            result: descriptor_for_item(&mut tx, caller, target).await?,
            created: false,
        };
        receipt.save(&mut tx, &outcome).await?;
        tx.commit().await.map_err(db)?;
        return Ok(outcome);
    }

    if let Some(target) = find_meeting_action_target(&mut tx, caller, &source).await? {
        let outcome = CaptureOutcome {
            result: descriptor_for_item(&mut tx, caller, target).await?,
            created: false,
        };
        receipt.save(&mut tx, &outcome).await?;
        tx.commit().await.map_err(db)?;
        return Ok(outcome);
    }

    let draft = &input.draft;
    let title = validate_title(&draft.title, "/draft/title")?;
    let type_key = validate_type_key(&draft.type_key, "/draft/typeKey")?;
    validate_priority(&draft.priority, "/draft/priority")?;
    if draft.description.chars().count() > 20_000 {
        return Err(invalid("/draft/description"));
    }
    if draft.acceptance.chars().count() > 10_000 {
        return Err(invalid("/draft/acceptance"));
    }
    if let Some(ref value) = draft.start_on {
        validate_date(value, "/draft/startOn")?;
    }
    if let Some(ref value) = draft.due_on {
        validate_date(value, "/draft/dueOn")?;
    }
    if let Some(ref value) = draft.publish_on {
        validate_date(value, "/draft/publishOn")?;
    }
    validate_date_range(
        draft.start_on.as_deref(),
        draft.due_on.as_deref(),
        "/draft/dueOn",
    )?;
    let labels = validate_labels(&draft.labels, "/draft/labels")?;

    let project_id = draft
        .project_id
        .as_deref()
        .map(|value| parse_id(value, "/draft/projectId"))
        .transpose()?;
    let team_id = draft
        .team_id
        .as_deref()
        .map(|value| parse_id(value, "/draft/teamId"))
        .transpose()?;
    let parent_id = draft
        .parent_id
        .as_deref()
        .map(|value| parse_id(value, "/draft/parentId"))
        .transpose()?;
    let assignee_id = draft
        .assignee_id
        .as_deref()
        .map(|value| parse_id(value, "/draft/assigneeId"))
        .transpose()?;
    let product_ids = dedup_uuids(&draft.product_ids, "/draft/productIds")?;
    let feature_ids = dedup_uuids(&draft.feature_ids, "/draft/featureIds")?;

    let prefix = match project_id {
        Some(pid) => resolve_project_prefix(&mut tx, caller, pid).await?,
        None => "WRK".to_owned(),
    };
    if let Some(tid) = team_id {
        team_exists(&mut tx, caller.org_id, tid).await?;
    }
    if let Some(aid) = assignee_id {
        assignee_checked(&mut tx, caller.org_id, aid, project_id, "/draft/assigneeId").await?;
    }

    if let Some(pid) = parent_id {
        if type_key == "epic" {
            return Err(conflict());
        }
        access::item(&mut tx, caller, pid, true).await?;
        let (p_project, p_type, p_category, p_archived): (Option<Uuid>, String, String, bool) =
            sqlx::query_as(
                "SELECT project_id, type_key, category, is_archived
                 FROM tasks WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(pid)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        if p_archived || p_type == "approval" || p_project != project_id {
            return Err(conflict());
        }
        if matches!(p_category.as_str(), "done" | "declined") && p_type != "epic" {
            return Err(conflict());
        }
        if item_depth(&mut tx, caller.org_id, pid).await? > 1 {
            return Err(conflict());
        }
    }

    for &pid in &product_ids {
        product_checked(&mut tx, caller, pid, false).await?;
    }
    for &fid in &feature_ids {
        feature_checked(&mut tx, caller, fid, false).await?;
    }

    let item_id = Uuid::now_v7();
    let key = next_key(&mut tx, caller.org_id, &prefix).await?;
    sqlx::query(
        "INSERT INTO tasks (
            id, org_id, key, title, description, acceptance, type_key, category, priority,
            parent_id, project_id, team_id, assignee_id, reporter_id,
            start_on, due_on, publish_on, field_values, labels
         ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, 'todo', $8,
            $9, $10, $11, $12, $13,
            $14::text::date, $15::text::date, $16::text::date, $17, $18
         )",
    )
    .bind(item_id)
    .bind(caller.org_id)
    .bind(&key)
    .bind(&title)
    .bind(&draft.description)
    .bind(&draft.acceptance)
    .bind(&type_key)
    .bind(&draft.priority)
    .bind(parent_id)
    .bind(project_id)
    .bind(team_id)
    .bind(assignee_id)
    .bind(caller.user_id)
    .bind(&draft.start_on)
    .bind(&draft.due_on)
    .bind(&draft.publish_on)
    .bind(Json(Value::Object(draft.field_values.clone())))
    .bind(&labels)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    for pid in product_ids {
        sqlx::query(
            "INSERT INTO work_products (id, org_id, item_id, product_id)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(item_id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    for fid in feature_ids {
        sqlx::query(
            "INSERT INTO work_features (id, org_id, item_id, feature_id)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(item_id)
        .bind(fid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let link_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO work_resource_links (
            id, org_id, item_id, relation, source_module, resource_type, resource_id,
            part_type, part_id, revision_id, created_by
         ) VALUES ($1, $2, $3, 'origin', $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(link_id)
    .bind(caller.org_id)
    .bind(item_id)
    .bind(&source.source_module)
    .bind(&source.resource_type)
    .bind(&source.resource_id)
    .bind(&source.part_type)
    .bind(&source.part_id)
    .bind(&source.revision_id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let capture_row_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO work_captures (
            id, org_id, capture_id, source_module, resource_type, resource_id,
            part_type, part_id, revision_id, target_kind, target_id, source_action_id,
            status, requested_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'work_item', $10, $11, 'committed', $12)",
    )
    .bind(capture_row_id)
    .bind(caller.org_id)
    .bind(capture_id)
    .bind(&source.source_module)
    .bind(&source.resource_type)
    .bind(&source.resource_id)
    .bind(&source.part_type)
    .bind(&source.part_id)
    .bind(&source.revision_id)
    .bind(item_id)
    .bind(&source.part_id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    record_history(
        &mut tx,
        caller.org_id,
        item_id,
        caller.user_id,
        "captured",
        1,
        None,
        None,
        serde_json::json!({
            "captureId": capture_id,
            "linkId": link_id,
            "sourceModule": source.source_module,
            "resourceType": source.resource_type,
        }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.captured",
            "work_item",
            item_id,
            serde_json::json!({
                "captureId": capture_id.to_string(),
                "linkId": link_id.to_string(),
                "sourceModule": source.source_module,
                "resourceType": source.resource_type,
                "resourceId": source.resource_id,
            }),
        )
        .await?;
    emit_event(
        &mut tx,
        caller.org_id,
        "work_capture.completed",
        "work_capture",
        capture_row_id,
        serde_json::json!({
            "captureId": capture_id.to_string(),
            "targetKind": "work_item",
            "targetId": item_id.to_string(),
        }),
    )
    .await?;
    if let Some(aid) = assignee_id {
        crate::items::events::emit_item_assigned(
            &mut tx,
            caller.org_id,
            item_id,
            caller.user_id,
            aid,
            1,
        )
        .await?;
    }

    let outcome = CaptureOutcome {
        result: CaptureResult {
            target_kind: "work_item".to_owned(),
            target_id: item_id.to_string(),
            key,
            title,
            version: 1,
        },
        created: true,
    };
    receipt.save(&mut tx, &outcome).await?;
    tx.commit().await.map_err(db)?;
    Ok(outcome)
}
