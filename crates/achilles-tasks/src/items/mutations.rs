//! Work item write commands: create, patch, and atomic bulk edit.
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

pub use crate::items::actions::{move_item, reparent_item, transition_item};
use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid,
    items::{
        assignee_checked, events, feature_checked,
        image_cleanup::schedule_removed_image_cleanups,
        images::{ImageSize, register_images_in_create},
        item_depth, next_key, product_checked, project_key_checked, query, recompute_epic_category,
        record_history, team_exists,
        types::{
            BulkEditResult, BulkEditWorkItems, NewWorkItem, PatchWorkItem, WorkItemChanges,
            WorkItemDetail,
        },
        validate_date, validate_date_range, validate_labels, validate_priority, validate_timestamp,
        validate_title, validate_type_key,
    },
    parse_id,
    receipt::Receipt,
};
use achilles_core::error_codes::ErrorCode;
use achilles_core::workspace_hooks::StorageQuotaContributor;
use serde_json::{Map, Value};
use sqlx::{PgConnection, PgPool, types::Json};
use uuid::Uuid;

fn dedup_uuids(values: &[String], field: &str) -> Result<Vec<Uuid>> {
    let mut out = Vec::with_capacity(values.len());
    for raw in values {
        let id = parse_id(raw, field)?;
        if !out.contains(&id) {
            out.push(id);
        }
    }
    Ok(out)
}

/// Checks whether a create request with `idempotency_key` already has a saved receipt, without
/// opening a write lock. Used before probing S3 for `imageBlobIds` so an idempotent replay answers
/// the first result without re-probing blobs.
pub async fn replay_create_item(
    pool: &PgPool,
    caller: &Caller,
    idempotency_key: &str,
    input: &NewWorkItem,
) -> Result<Option<WorkItemDetail>> {
    let receipt = Receipt::new(caller, "/work-items", idempotency_key, input)?;
    let mut tx = begin(pool, caller, false).await?;
    match receipt.replay::<WorkItemDetail>(&mut tx).await? {
        Some(saved) => Ok(Some(
            super::detail::replay_detail(&mut tx, caller, saved).await?,
        )),
        None => Ok(None),
    }
}

/// Creates a new work item with an immutable key (`WRK-N` or `<PROJECT_KEY>-N`).
pub async fn create_item(
    pool: &PgPool,
    caller: &Caller,
    idempotency_key: &str,
    input: NewWorkItem,
) -> Result<WorkItemDetail> {
    create_item_with_images(
        pool,
        caller,
        idempotency_key,
        input,
        &[],
        u64::MAX,
        u64::MAX,
        &[],
    )
    .await
}

/// Creates a new work item and registers its pre-probed `imageBlobIds` in the same transaction.
#[allow(
    clippy::too_many_arguments,
    reason = "create command plus optional pre-probed images and storage quota context"
)]
pub async fn create_item_with_images(
    pool: &PgPool,
    caller: &Caller,
    idempotency_key: &str,
    input: NewWorkItem,
    probed_images: &[(Uuid, ImageSize)],
    max_blob_size_bytes: u64,
    quota_limit: u64,
    contributors: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
) -> Result<WorkItemDetail> {
    let receipt = Receipt::new(caller, "/work-items", idempotency_key, &input)?;
    let mut tx = begin(pool, caller, true).await?;
    if let Some(saved) = receipt.replay::<WorkItemDetail>(&mut tx).await? {
        return super::detail::replay_detail(&mut tx, caller, saved).await;
    }
    if caller.is_guest() {
        return Err(denied());
    }

    let title = validate_title(&input.title, "/title")?;
    let type_key = validate_type_key(&input.type_key, "/typeKey")?;
    validate_priority(&input.priority, "/priority")?;
    if input.description.chars().count() > 20_000 {
        return Err(invalid("/description"));
    }
    if input.acceptance.chars().count() > 10_000 {
        return Err(invalid("/acceptance"));
    }
    if let Some(ref s) = input.start_on {
        validate_date(s, "/startOn")?;
    }
    if let Some(ref d) = input.due_on {
        validate_date(d, "/dueOn")?;
    }
    if let Some(ref p) = input.publish_on {
        validate_date(p, "/publishOn")?;
    }
    validate_date_range(input.start_on.as_deref(), input.due_on.as_deref(), "/dueOn")?;
    let labels = validate_labels(&input.labels, "/labels")?;
    if input.checklist.len() > 100 {
        return Err(invalid("/checklist"));
    }
    if input.image_blob_ids.len() > 20 {
        return Err(invalid("/imageBlobIds"));
    }
    let mut checklist_texts = Vec::with_capacity(input.checklist.len());
    for entry in &input.checklist {
        let trimmed = entry.trim();
        let len = trimmed.chars().count();
        if !(1..=160).contains(&len) {
            return Err(invalid("/checklist"));
        }
        checklist_texts.push(trimmed.to_owned());
    }

    let project_id = input
        .project_id
        .as_deref()
        .map(|s| parse_id(s, "/projectId"))
        .transpose()?;
    let team_id = input
        .team_id
        .as_deref()
        .map(|s| parse_id(s, "/teamId"))
        .transpose()?;
    let parent_id = input
        .parent_id
        .as_deref()
        .map(|s| parse_id(s, "/parentId"))
        .transpose()?;
    let assignee_id = input
        .assignee_id
        .as_deref()
        .map(|s| parse_id(s, "/assigneeId"))
        .transpose()?;
    let product_ids = dedup_uuids(&input.product_ids, "/productIds")?;
    let feature_ids = dedup_uuids(&input.feature_ids, "/featureIds")?;

    let prefix = match project_id {
        Some(pid) => project_key_checked(&mut tx, caller, pid, true).await?,
        None => "WRK".to_owned(),
    };
    if let Some(tid) = team_id {
        team_exists(&mut tx, caller.org_id, tid).await?;
    }
    if let Some(aid) = assignee_id {
        assignee_checked(&mut tx, caller.org_id, aid, project_id, "/assigneeId").await?;
    }

    if let Some(pid) = parent_id {
        if type_key == "epic" {
            return Err(conflict());
        }
        access::item(&mut tx, caller, pid, true).await?;
        let (p_project, p_type, p_cat, p_archived): (Option<Uuid>, String, String, bool) =
            sqlx::query_as(
                "SELECT project_id, type_key, category, is_archived FROM tasks WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(pid)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        if p_archived || p_type == "approval" || p_project != project_id {
            return Err(conflict());
        }
        if matches!(p_cat.as_str(), "done" | "declined") && p_type != "epic" {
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

    let id = Uuid::now_v7();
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
    .bind(id)
    .bind(caller.org_id)
    .bind(&key)
    .bind(&title)
    .bind(&input.description)
    .bind(&input.acceptance)
    .bind(&type_key)
    .bind(&input.priority)
    .bind(parent_id)
    .bind(project_id)
    .bind(team_id)
    .bind(assignee_id)
    .bind(caller.user_id)
    .bind(&input.start_on)
    .bind(&input.due_on)
    .bind(&input.publish_on)
    .bind(Json(Value::Object(input.field_values)))
    .bind(&labels)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    for pid in product_ids {
        sqlx::query(
            "INSERT INTO work_products (id, org_id, item_id, product_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    for fid in feature_ids {
        sqlx::query(
            "INSERT INTO work_features (id, org_id, item_id, feature_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(fid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    for (pos, text) in checklist_texts.into_iter().enumerate() {
        let pos_i32 = i32::try_from(pos).map_err(|_| invalid("/checklist"))?;
        sqlx::query(
            "INSERT INTO checklist_entries (id, org_id, item_id, position, text)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pos_i32)
        .bind(text)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    if let Some(pid) = parent_id {
        recompute_epic_category(&mut tx, caller.org_id, pid).await?;
    }

    register_images_in_create(
        &mut tx,
        caller,
        id,
        probed_images,
        max_blob_size_bytes,
        quota_limit,
        contributors,
    )
    .await?;

    if let Some(aid) = assignee_id {
        events::emit_item_assigned(&mut tx, caller.org_id, id, caller.user_id, aid, 1).await?;
    }

    record_history(
        &mut tx,
        caller.org_id,
        id,
        caller.user_id,
        "created",
        1,
        None,
        None,
        serde_json::json!({ "key": key }),
    )
    .await?;

    caller
        .audit(
            &mut tx,
            "work.item_created",
            "work_item",
            id,
            serde_json::json!({ "key": key }),
        )
        .await?;

    let detail = query::load_detail(&mut tx, caller, id).await?;
    receipt.save(&mut tx, &detail).await?;
    tx.commit().await.map_err(db)?;
    Ok(detail)
}

struct ValidatedChanges {
    title: Option<String>,
    description: Option<String>,
    acceptance: Option<String>,
    priority: Option<String>,
    assignee_id: Option<Option<Uuid>>,
    team_id: Option<Option<Uuid>>,
    start_on: Option<Option<String>>,
    due_on: Option<Option<String>>,
    publish_on: Option<Option<String>>,
    published_at: Option<Option<String>>,
    labels: Option<Vec<String>>,
    field_values: Option<Map<String, Value>>,
    is_archived: Option<bool>,
}

async fn validate_changes(
    conn: &mut PgConnection,
    caller: &Caller,
    changes: WorkItemChanges,
    prefix: &str,
) -> Result<ValidatedChanges> {
    if changes.is_empty() {
        return Err(invalid(prefix));
    }
    if caller.is_guest()
        && (changes.assignee_id.is_some()
            || changes.team_id.is_some()
            || changes.is_archived.is_some())
    {
        return Err(denied());
    }
    let title = changes
        .title
        .as_deref()
        .map(|t| validate_title(t, &format!("{prefix}/title")))
        .transpose()?;
    if let Some(ref d) = changes.description
        && d.chars().count() > 20_000
    {
        return Err(invalid(&format!("{prefix}/description")));
    }
    if let Some(ref a) = changes.acceptance
        && a.chars().count() > 10_000
    {
        return Err(invalid(&format!("{prefix}/acceptance")));
    }
    if let Some(ref p) = changes.priority {
        validate_priority(p, &format!("{prefix}/priority"))?;
    }
    let assignee_id = match changes.assignee_id {
        Some(Some(ref s)) => Some(Some(parse_id(s, &format!("{prefix}/assigneeId"))?)),
        Some(None) => Some(None),
        None => None,
    };
    let team_id = match changes.team_id {
        Some(Some(ref raw)) => {
            let tid = parse_id(raw, &format!("{prefix}/teamId"))?;
            team_exists(conn, caller.org_id, tid).await?;
            Some(Some(tid))
        }
        Some(None) => Some(None),
        None => None,
    };
    if let Some(Some(ref s)) = changes.start_on {
        validate_date(s, &format!("{prefix}/startOn"))?;
    }
    if let Some(Some(ref d)) = changes.due_on {
        validate_date(d, &format!("{prefix}/dueOn"))?;
    }
    if let Some(Some(ref p)) = changes.publish_on {
        validate_date(p, &format!("{prefix}/publishOn"))?;
    }
    if let Some(Some(ref ts)) = changes.published_at {
        validate_timestamp(ts, &format!("{prefix}/publishedAt"))?;
    }
    let labels = changes
        .labels
        .as_deref()
        .map(|l| validate_labels(l, &format!("{prefix}/labels")))
        .transpose()?;

    Ok(ValidatedChanges {
        title,
        description: changes.description,
        acceptance: changes.acceptance,
        priority: changes.priority,
        assignee_id,
        team_id,
        start_on: changes.start_on,
        due_on: changes.due_on,
        publish_on: changes.publish_on,
        published_at: changes.published_at,
        labels,
        field_values: changes.field_values,
        is_archived: changes.is_archived,
    })
}

#[derive(sqlx::FromRow)]
struct LockedItemRow {
    id: Uuid,
    version: i64,
    project_id: Option<Uuid>,
    parent_id: Option<Uuid>,
    is_archived: bool,
    start_on: Option<String>,
    due_on: Option<String>,
    title: String,
    description: String,
    acceptance: String,
    priority: String,
    assignee_id: Option<Uuid>,
    team_id: Option<Uuid>,
    publish_on: Option<String>,
    published_at: Option<String>,
    labels: Vec<String>,
    field_values: Json<Value>,
}

async fn load_locked_item(
    conn: &mut PgConnection,
    org_id: Uuid,
    id: Uuid,
) -> Result<LockedItemRow> {
    sqlx::query_as(
        "SELECT id, version, project_id, parent_id, is_archived,
            to_char(start_on, 'YYYY-MM-DD') AS start_on,
            to_char(due_on, 'YYYY-MM-DD') AS due_on,
            title, description, acceptance, priority, assignee_id, team_id,
            to_char(publish_on, 'YYYY-MM-DD') AS publish_on,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS published_at,
            labels, field_values
         FROM tasks
         WHERE org_id = $1 AND id = $2
         FOR UPDATE",
    )
    .bind(org_id)
    .bind(id)
    .fetch_one(conn)
    .await
    .map_err(db)
}

async fn apply_validated_changes(
    conn: &mut PgConnection,
    caller: &Caller,
    item: &LockedItemRow,
    changes: &ValidatedChanges,
    expected_version: i64,
    prefix: &str,
) -> Result<(i64, Option<Uuid>)> {
    if item.version != expected_version {
        return Err(conflict());
    }
    if item.is_archived && changes.is_archived != Some(false) {
        return Err(conflict());
    }
    if let Some(Some(assignee)) = changes.assignee_id {
        assignee_checked(
            conn,
            caller.org_id,
            assignee,
            item.project_id,
            &format!("{prefix}/assigneeId"),
        )
        .await?;
    }
    let next_start = match &changes.start_on {
        Some(v) => v.clone(),
        None => item.start_on.clone(),
    };
    let next_due = match &changes.due_on {
        Some(v) => v.clone(),
        None => item.due_on.clone(),
    };
    validate_date_range(
        next_start.as_deref(),
        next_due.as_deref(),
        &format!("{prefix}/dueOn"),
    )?;

    let next_title = changes.title.as_deref().unwrap_or(&item.title);
    let next_desc = changes.description.as_deref().unwrap_or(&item.description);
    let next_acc = changes.acceptance.as_deref().unwrap_or(&item.acceptance);
    let next_prio = changes.priority.as_deref().unwrap_or(&item.priority);
    let next_assignee = match changes.assignee_id {
        Some(v) => v,
        None => item.assignee_id,
    };
    let next_team = match changes.team_id {
        Some(v) => v,
        None => item.team_id,
    };
    let next_publish_on = match &changes.publish_on {
        Some(v) => v.clone(),
        None => item.publish_on.clone(),
    };
    let next_published_at = match &changes.published_at {
        Some(v) => v.clone(),
        None => item.published_at.clone(),
    };
    let next_labels = changes.labels.as_ref().unwrap_or(&item.labels);
    let next_field_values = match &changes.field_values {
        Some(m) => Value::Object(m.clone()),
        None => item.field_values.0.clone(),
    };
    let next_archived = changes.is_archived.unwrap_or(item.is_archived);

    let updated = sqlx::query(
        "UPDATE tasks
         SET title = $3,
             description = $4,
             acceptance = $5,
             priority = $6,
             assignee_id = $7,
             team_id = $8,
             team_detached = CASE WHEN $8::uuid IS NOT NULL THEN false ELSE team_detached END,
             start_on = $9::text::date,
             due_on = $10::text::date,
             publish_on = $11::text::date,
             published_at = $12::text::timestamptz,
             labels = $13,
             field_values = $14,
             is_archived = $15,
             version = version + 1,
             updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $16",
    )
    .bind(caller.org_id)
    .bind(item.id)
    .bind(next_title)
    .bind(next_desc)
    .bind(next_acc)
    .bind(next_prio)
    .bind(next_assignee)
    .bind(next_team)
    .bind(&next_start)
    .bind(&next_due)
    .bind(&next_publish_on)
    .bind(&next_published_at)
    .bind(next_labels)
    .bind(Json(next_field_values))
    .bind(next_archived)
    .bind(expected_version)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    if next_desc != item.description || next_acc != item.acceptance {
        schedule_removed_image_cleanups(
            conn,
            caller.org_id,
            item.id,
            &[item.description.as_str(), item.acceptance.as_str()],
            &[next_desc, next_acc],
        )
        .await
        .map_err(db)?;
    }
    let new_version = expected_version + 1;

    if next_archived != item.is_archived
        && let Some(pid) = item.parent_id
    {
        recompute_epic_category(conn, caller.org_id, pid).await?;
    }

    // An item archived by the same change sends no assignment notification.
    let newly_assigned = (!next_archived && next_assignee != item.assignee_id)
        .then_some(next_assignee)
        .flatten();

    let event = match (item.is_archived, next_archived) {
        (false, true) => "archived",
        (true, false) => "restored",
        _ => "updated",
    };
    record_history(
        conn,
        caller.org_id,
        item.id,
        caller.user_id,
        event,
        new_version,
        None,
        None,
        serde_json::json!({}),
    )
    .await?;

    Ok((new_version, newly_assigned))
}

async fn given_up_detail_snapshot(
    conn: &mut PgConnection,
    org_id: Uuid,
    id: Uuid,
    mut detail: WorkItemDetail,
    changes: &ValidatedChanges,
    new_version: i64,
) -> Result<WorkItemDetail> {
    if let Some(ref title) = changes.title {
        detail.title = title.clone();
    }
    if let Some(ref description) = changes.description {
        detail.description = description.clone();
    }
    if let Some(ref acceptance) = changes.acceptance {
        detail.acceptance = acceptance.clone();
    }
    if let Some(ref priority) = changes.priority {
        detail.priority = priority.clone();
    }
    if let Some(team_id) = changes.team_id {
        detail.team_id = team_id.map(|t| t.to_string());
    }
    if let Some(ref start_on) = changes.start_on {
        detail.start_on = start_on.clone();
    }
    if let Some(ref due_on) = changes.due_on {
        detail.due_on = due_on.clone();
    }
    if let Some(ref publish_on) = changes.publish_on {
        detail.publish_on = publish_on.clone();
    }
    if let Some(ref labels) = changes.labels {
        detail.labels = labels.clone();
    }
    if let Some(ref field_values) = changes.field_values {
        detail.field_values = field_values.clone();
    }
    if let Some(is_archived) = changes.is_archived {
        detail.is_archived = is_archived;
    }
    if let Some(assignee) = changes.assignee_id {
        detail.assignee_id = assignee.map(|a| a.to_string());
    }
    detail.version = new_version;
    detail.capabilities.can_edit = false;
    detail.capabilities.can_move = false;
    detail.capabilities.can_reparent = false;
    detail.capabilities.can_transition = false;
    detail.capabilities.can_manage_links = false;
    detail.capabilities.can_comment = false;
    detail.capabilities.can_promote_checklist = false;
    (detail.updated_at, detail.published_at) = sqlx::query_as(
        "SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
         FROM tasks WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(id)
    .fetch_one(conn)
    .await
    .map_err(db)?;
    Ok(detail)
}

/// Patches allowed fields of a work item with optimistic locking (`expectedVersion`).
pub async fn patch_item(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    input: PatchWorkItem,
) -> Result<WorkItemDetail> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    access::item(&mut tx, caller, id, true).await?;
    let changes = validate_changes(&mut tx, caller, input.changes, "/changes").await?;
    let locked = load_locked_item(&mut tx, caller.org_id, id).await?;
    let gives_up_no_project = locked.project_id.is_none()
        && locked.assignee_id == Some(caller.user_id)
        && changes
            .assignee_id
            .is_some_and(|next| next != Some(caller.user_id));
    // Capture the authorized snapshot before the assignee changes so a projectless assignee who loses
    // read access on commit still gets the response instead of rolling back with 404.
    let pre_detail = if gives_up_no_project {
        Some(query::load_detail(&mut tx, caller, id).await?)
    } else {
        None
    };
    let (new_version, newly_assigned) = apply_validated_changes(
        &mut tx,
        caller,
        &locked,
        &changes,
        input.expected_version,
        "/changes",
    )
    .await?;

    if let Some(new_assignee) = newly_assigned {
        events::emit_item_assigned(
            &mut tx,
            caller.org_id,
            id,
            caller.user_id,
            new_assignee,
            new_version,
        )
        .await?;
    }

    caller
        .audit(
            &mut tx,
            "work.item_updated",
            "work_item",
            id,
            serde_json::json!({}),
        )
        .await?;

    let detail = match query::load_detail(&mut tx, caller, id).await {
        Ok(detail) => detail,
        Err(err) if gives_up_no_project && err.code() == ErrorCode::NotFound => {
            let snapshot = pre_detail.ok_or(err)?;
            given_up_detail_snapshot(&mut tx, caller.org_id, id, snapshot, &changes, new_version)
                .await?
        }
        Err(err) => return Err(err),
    };
    tx.commit().await.map_err(db)?;
    Ok(detail)
}

/// Atomically applies one change set across multiple targets. Any stale version or ACL failure
/// aborts the entire transaction with zero writes.
pub async fn bulk_edit_items(
    pool: &PgPool,
    caller: &Caller,
    idempotency_key: Option<&str>,
    input: BulkEditWorkItems,
) -> Result<BulkEditResult> {
    if input.targets.is_empty() || input.targets.len() > 100 {
        return Err(invalid("/targets"));
    }
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, "/work-items/bulk-edit", k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<BulkEditResult>(&mut tx).await?
    {
        let ids = saved
            .items
            .iter()
            .map(|item| parse_id(&item.id, "id"))
            .collect::<Result<Vec<_>>>()?;
        let visible = query::load_summaries_by_ids(&mut tx, caller, &ids).await?;
        if !saved.items.iter().all(|item| {
            visible.iter().any(|row| {
                row.id == item.id
                    && row.project_id == item.project_id
                    && row.parent_id == item.parent_id
            })
        }) {
            return Err(crate::missing());
        }
        return Ok(saved);
    }
    if caller.is_guest() {
        return Err(denied());
    }

    let mut seen = HashSet::with_capacity(input.targets.len());
    let mut pairs = Vec::with_capacity(input.targets.len());
    for (idx, target) in input.targets.iter().enumerate() {
        let id = parse_id(&target.id, &format!("/targets/{idx}/id"))?;
        if target.expected_version <= 0 {
            return Err(invalid(&format!("/targets/{idx}/expectedVersion")));
        }
        if !seen.insert(id) {
            return Err(invalid("/targets"));
        }
        pairs.push((idx, id, target.expected_version));
    }
    // Sort by ID for deterministic lock ordering (C03), keeping `idx` for request-order events.
    pairs.sort_by_key(|&(_, id, _)| id);

    let changes = validate_changes(&mut tx, caller, input.changes, "/changes").await?;

    // Phase 1: validate ACL, lock, version, archive, assignee, and date range for EVERY target.
    let mut locked_rows = Vec::with_capacity(pairs.len());
    for &(req_idx, id, expected_version) in &pairs {
        access::item(&mut tx, caller, id, true).await?;
        let locked = load_locked_item(&mut tx, caller.org_id, id).await?;
        if locked.version != expected_version {
            return Err(conflict());
        }
        if locked.is_archived && changes.is_archived != Some(false) {
            return Err(conflict());
        }
        if let Some(Some(assignee)) = changes.assignee_id {
            assignee_checked(
                &mut tx,
                caller.org_id,
                assignee,
                locked.project_id,
                "/changes/assigneeId",
            )
            .await?;
        }
        let next_start = match &changes.start_on {
            Some(v) => v.as_deref(),
            None => locked.start_on.as_deref(),
        };
        let next_due = match &changes.due_on {
            Some(v) => v.as_deref(),
            None => locked.due_on.as_deref(),
        };
        validate_date_range(next_start, next_due, "/changes/dueOn")?;
        locked_rows.push((req_idx, locked, expected_version));
    }

    // Phase 2: apply updates atomically within the same transaction.
    let mut ids = Vec::with_capacity(locked_rows.len());
    let mut assigned_by_recipient: BTreeMap<Uuid, Vec<(usize, Uuid, i64)>> = BTreeMap::new();
    for (req_idx, locked, expected_version) in &locked_rows {
        let (new_version, newly_assigned) = apply_validated_changes(
            &mut tx,
            caller,
            locked,
            &changes,
            *expected_version,
            "/changes",
        )
        .await?;
        if let Some(recipient) = newly_assigned {
            assigned_by_recipient.entry(recipient).or_default().push((
                *req_idx,
                locked.id,
                new_version,
            ));
        }
        ids.push(locked.id);
    }

    for (recipient, mut items) in assigned_by_recipient {
        items.sort_by_key(|&(req_idx, _, _)| req_idx);
        let item_ids: Vec<Uuid> = items.iter().map(|&(_, id, _)| id).collect();
        let first_seq = items.first().map_or(1, |&(_, _, v)| v);
        events::emit_items_assigned(
            &mut tx,
            caller.org_id,
            &item_ids,
            caller.user_id,
            recipient,
            first_seq,
        )
        .await?;
    }

    caller
        .audit(
            &mut tx,
            "work.items_bulk_edited",
            "work_item",
            ids.first().copied().unwrap_or_else(Uuid::now_v7),
            serde_json::json!({ "count": ids.len() }),
        )
        .await?;

    let items = query::load_summaries_by_ids(&mut tx, caller, &ids).await?;
    let result = BulkEditResult { items };
    if let Some(ref r) = receipt {
        r.save(&mut tx, &result).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(result)
}
