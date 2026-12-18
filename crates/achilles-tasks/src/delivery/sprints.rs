//! Project-scoped sprints with immutable start/finish snapshots and replay-safe carry-over.
use super::{project_access, validate_date, validate_text};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkSprint {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub goal: String,
    pub status: String,
    pub starts_on: String,
    pub ends_on: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub item_ids: Vec<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SprintSnapshot {
    pub item_id: String,
    pub item_key: String,
    pub item_category: String,
    pub carried_to_sprint_id: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkSprintDetail {
    pub sprint: WorkSprint,
    pub start_snapshots: Vec<SprintSnapshot>,
    pub finish_snapshots: Vec<SprintSnapshot>,
    pub carried_item_ids: Vec<String>,
    pub completed_item_ids: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewSprint {
    pub name: String,
    #[serde(default)]
    pub goal: String,
    pub starts_on: String,
    pub ends_on: String,
    #[serde(default)]
    pub item_ids: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplaceSprintItems {
    pub expected_version: i64,
    pub item_ids: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartSprint {
    pub expected_version: i64,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinishSprint {
    pub expected_version: i64,
    pub next_sprint_id: Option<String>,
}

const SPRINT_COLS: &str = "
    s.id::text, s.project_id::text, s.name, s.goal, s.status,
    to_char(s.starts_on, 'YYYY-MM-DD') AS starts_on,
    to_char(s.ends_on, 'YYYY-MM-DD') AS ends_on,
    to_char(s.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at,
    to_char(s.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS finished_at,
    ARRAY(
        SELECT i.item_id::text FROM work_sprint_items i
        WHERE i.org_id = s.org_id AND i.sprint_id = s.id
        ORDER BY i.item_id
    ) AS item_ids,
    s.version,
    to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
    to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

#[derive(sqlx::FromRow)]
struct SprintRow {
    id: String,
    project_id: String,
    name: String,
    goal: String,
    status: String,
    starts_on: String,
    ends_on: String,
    started_at: Option<String>,
    finished_at: Option<String>,
    item_ids: Vec<String>,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl From<SprintRow> for WorkSprint {
    fn from(r: SprintRow) -> Self {
        Self {
            id: r.id,
            project_id: r.project_id,
            name: r.name,
            goal: r.goal,
            status: r.status,
            starts_on: r.starts_on,
            ends_on: r.ends_on,
            started_at: r.started_at,
            finished_at: r.finished_at,
            item_ids: r.item_ids,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

#[derive(sqlx::FromRow)]
struct SnapshotRow {
    phase: String,
    item_id: String,
    item_key: String,
    item_category: String,
    carried_to_sprint_id: Option<String>,
    completed_at: Option<String>,
}

async fn load_sprint_detail(
    conn: &mut PgConnection,
    org_id: Uuid,
    sprint_id: Uuid,
) -> Result<WorkSprintDetail> {
    let sql = format!("SELECT {SPRINT_COLS} FROM work_sprints s WHERE s.org_id = $1 AND s.id = $2");
    let row: SprintRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(sprint_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let snaps: Vec<SnapshotRow> = sqlx::query_as(
        "SELECT phase, item_id::text, item_key, item_category, carried_to_sprint_id::text,
                to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS completed_at
         FROM work_sprint_snapshots
         WHERE org_id = $1 AND sprint_id = $2
         ORDER BY phase ASC, item_id ASC",
    )
    .bind(org_id)
    .bind(sprint_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;

    let mut start_snapshots = Vec::new();
    let mut finish_snapshots = Vec::new();
    let mut carried_item_ids = Vec::new();
    let mut completed_item_ids = Vec::new();
    for s in snaps {
        let is_finish = s.phase == "finish";
        if is_finish {
            if s.completed_at.is_some() {
                completed_item_ids.push(s.item_id.clone());
            } else {
                carried_item_ids.push(s.item_id.clone());
            }
        }
        let snap = SprintSnapshot {
            item_id: s.item_id,
            item_key: s.item_key,
            item_category: s.item_category,
            carried_to_sprint_id: s.carried_to_sprint_id,
            completed_at: s.completed_at,
        };
        if is_finish {
            finish_snapshots.push(snap);
        } else {
            start_snapshots.push(snap);
        }
    }

    Ok(WorkSprintDetail {
        sprint: WorkSprint::from(row),
        start_snapshots,
        finish_snapshots,
        carried_item_ids,
        completed_item_ids,
    })
}

/// Validates and assigns a set of items to `sprint_id`. Rejects standalone items, items belonging
/// to another project, and items locked inside another active or finished sprint.
async fn assign_items(
    conn: &mut PgConnection,
    caller: &Caller,
    project_id: Uuid,
    sprint_id: Uuid,
    raw_ids: &[String],
) -> Result<()> {
    if raw_ids.len() > 500 {
        return Err(invalid("/itemIds"));
    }
    let mut parsed = Vec::with_capacity(raw_ids.len());
    for raw in raw_ids {
        let item_id = parse_id(raw, "/itemIds")?;
        if parsed.contains(&item_id) {
            return Err(invalid("/itemIds"));
        }
        parsed.push(item_id);
    }

    for &item_id in &parsed {
        // Ensure caller can edit this item and the item belongs to this exact project.
        access::item(&mut *conn, caller, item_id, true).await?;
        let item_project: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM tasks WHERE org_id = $1 AND id = $2")
                .bind(caller.org_id)
                .bind(item_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?
                .flatten();
        if item_project != Some(project_id) {
            return Err(conflict());
        }

        let current_sprint: Option<(Uuid, String)> = sqlx::query_as(
            "SELECT i.sprint_id, s.status
             FROM work_sprint_items i
             JOIN work_sprints s ON s.org_id = i.org_id AND s.id = i.sprint_id
             WHERE i.org_id = $1 AND i.item_id = $2",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
        if let Some((other_sprint_id, other_status)) = current_sprint
            && other_sprint_id != sprint_id
            && other_status != "planned"
        {
            return Err(conflict());
        }
    }

    sqlx::query("DELETE FROM work_sprint_items WHERE org_id = $1 AND sprint_id = $2")
        .bind(caller.org_id)
        .bind(sprint_id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;

    for item_id in parsed {
        sqlx::query(
            "INSERT INTO work_sprint_items(id, org_id, project_id, sprint_id, item_id, added_by)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (org_id, item_id)
             DO UPDATE SET sprint_id = EXCLUDED.sprint_id, added_by = EXCLUDED.added_by, updated_at = now()",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(project_id)
        .bind(sprint_id)
        .bind(item_id)
        .bind(caller.user_id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }
    Ok(())
}

pub async fn list_sprints(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<WorkSprint>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = project_access(&mut tx, caller, project_id).await?;
    let sql = format!(
        "SELECT {SPRINT_COLS} FROM work_sprints s
         WHERE s.org_id = $1 AND s.project_id = $2 AND s.id > $3
         ORDER BY s.id ASC LIMIT $4"
    );
    let rows: Vec<SprintRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(
        rows.into_iter().map(WorkSprint::from).collect(),
        limit,
        |s| s.id.clone(),
    ))
}

pub async fn get_sprint(
    pool: &PgPool,
    caller: &Caller,
    sprint_id: Uuid,
) -> Result<WorkSprintDetail> {
    let mut tx = begin(pool, caller, false).await?;
    let project_id: Uuid =
        sqlx::query_scalar("SELECT project_id FROM work_sprints WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(sprint_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
    let _ = project_access(&mut tx, caller, project_id).await?;
    load_sprint_detail(&mut tx, caller.org_id, sprint_id).await
}

pub async fn create_sprint(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: NewSprint,
) -> Result<WorkSprint> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }

    let route = format!("/projects/{project_id}/sprints");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<WorkSprint>(&mut tx).await? {
        return Ok(saved);
    }

    if proj.state != "active" {
        return Err(conflict());
    }
    let name = validate_text(&input.name, "/name", 1, 120)?;
    let goal = input.goal.trim();
    if goal.chars().count() > 2000 {
        return Err(invalid("/goal"));
    }
    let starts_on = validate_date(&input.starts_on, "/startsOn")?;
    let ends_on = validate_date(&input.ends_on, "/endsOn")?;
    if ends_on < starts_on {
        return Err(invalid("/endsOn"));
    }

    let sprint_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO work_sprints(id, org_id, project_id, name, goal, starts_on, ends_on)
         VALUES ($1, $2, $3, $4, $5, $6::text::date, $7::text::date)",
    )
    .bind(sprint_id)
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&name)
    .bind(goal)
    .bind(starts_on)
    .bind(ends_on)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    if !input.item_ids.is_empty() {
        assign_items(&mut tx, caller, project_id, sprint_id, &input.item_ids).await?;
    }

    let detail = load_sprint_detail(&mut tx, caller.org_id, sprint_id).await?;
    caller
        .audit(
            &mut tx,
            "work.sprint_created",
            "work_sprint",
            sprint_id,
            serde_json::json!({ "projectId": project_id }),
        )
        .await?;
    receipt.save(&mut tx, &detail.sprint).await?;
    tx.commit().await.map_err(db)?;
    Ok(detail.sprint)
}

pub async fn replace_sprint_items(
    pool: &PgPool,
    caller: &Caller,
    sprint_id: Uuid,
    input: ReplaceSprintItems,
) -> Result<WorkSprintDetail> {
    let mut tx = begin(pool, caller, true).await?;
    let meta: Option<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT project_id, status, version FROM work_sprints WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (project_id, status, version) = meta.ok_or_else(missing)?;
    access::project(&mut tx, caller, project_id, true).await?;

    if status == "finished" || version != input.expected_version {
        return Err(conflict());
    }
    assign_items(&mut tx, caller, project_id, sprint_id, &input.item_ids).await?;
    let updated = sqlx::query(
        "UPDATE work_sprints SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    let result = load_sprint_detail(&mut tx, caller.org_id, sprint_id).await?;
    caller
        .audit(
            &mut tx,
            "work.sprint_items_updated",
            "work_sprint",
            sprint_id,
            serde_json::json!({ "projectId": project_id }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn start_sprint(
    pool: &PgPool,
    caller: &Caller,
    sprint_id: Uuid,
    key: &str,
    input: StartSprint,
) -> Result<WorkSprintDetail> {
    let mut tx = begin(pool, caller, true).await?;
    let meta: Option<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT project_id, status, version FROM work_sprints WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (project_id, status, version) = meta.ok_or_else(missing)?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }

    let route = format!("/sprints/{sprint_id}/start");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<WorkSprintDetail>(&mut tx).await? {
        return Ok(saved);
    }

    if proj.state != "active" || status != "planned" || version != input.expected_version {
        return Err(conflict());
    }
    let has_active: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM work_sprints WHERE org_id = $1 AND project_id = $2 AND status = 'active'
         )",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if has_active {
        return Err(conflict());
    }

    let updated = sqlx::query(
        "UPDATE work_sprints
         SET status = 'active', started_at = now(), version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3 AND status = 'planned'",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    // Freeze initial sprint scope snapshot.
    let items: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT i.item_id, t.key, t.category
         FROM work_sprint_items i
         JOIN tasks t ON t.org_id = i.org_id AND t.id = i.item_id
         WHERE i.org_id = $1 AND i.sprint_id = $2
         ORDER BY i.item_id ASC",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    for (item_id, item_key, item_category) in items {
        sqlx::query(
            "INSERT INTO work_sprint_snapshots(id, org_id, sprint_id, phase, item_id, item_key, item_category)
             VALUES ($1, $2, $3, 'start', $4, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(sprint_id)
        .bind(item_id)
        .bind(&item_key)
        .bind(&item_category)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let result = load_sprint_detail(&mut tx, caller.org_id, sprint_id).await?;
    caller
        .audit(
            &mut tx,
            "work.sprint_started",
            "work_sprint",
            sprint_id,
            serde_json::json!({ "projectId": project_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn finish_sprint(
    pool: &PgPool,
    caller: &Caller,
    sprint_id: Uuid,
    key: &str,
    input: FinishSprint,
) -> Result<WorkSprintDetail> {
    let mut tx = begin(pool, caller, true).await?;
    let meta: Option<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT project_id, status, version FROM work_sprints WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (project_id, status, version) = meta.ok_or_else(missing)?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if !proj.is_manager {
        return Err(denied());
    }

    let route = format!("/sprints/{sprint_id}/finish");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<WorkSprintDetail>(&mut tx).await? {
        return Ok(saved);
    }

    if proj.state != "active" || status != "active" || version != input.expected_version {
        return Err(conflict());
    }

    let next_sprint_id = input
        .next_sprint_id
        .as_deref()
        .map(|s| parse_id(s, "/nextSprintId"))
        .transpose()?;
    if let Some(next_id) = next_sprint_id {
        if next_id == sprint_id {
            return Err(conflict());
        }
        let next_meta: Option<(Uuid, String)> = sqlx::query_as(
            "SELECT project_id, status FROM work_sprints WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(next_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let (next_project_id, next_status) = next_meta.ok_or_else(missing)?;
        if next_project_id != project_id || next_status != "planned" {
            return Err(conflict());
        }
    }

    let items: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT i.item_id, t.key, t.category
         FROM work_sprint_items i
         JOIN tasks t ON t.org_id = i.org_id AND t.id = i.item_id
         WHERE i.org_id = $1 AND i.sprint_id = $2
         ORDER BY i.item_id ASC",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;

    let mut carried_any = false;
    for (item_id, item_key, item_category) in items {
        let is_done = matches!(item_category.as_str(), "done" | "declined");
        if is_done {
            // Completed items remain frozen on the finished sprint.
            sqlx::query(
                "INSERT INTO work_sprint_snapshots(
                    id, org_id, sprint_id, phase, item_id, item_key, item_category, completed_at
                 ) VALUES ($1, $2, $3, 'finish', $4, $5, $6, now())",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(sprint_id)
            .bind(item_id)
            .bind(&item_key)
            .bind(&item_category)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        } else {
            carried_any = true;
            sqlx::query(
                "INSERT INTO work_sprint_snapshots(
                    id, org_id, sprint_id, phase, item_id, item_key, item_category, carried_to_sprint_id
                 ) VALUES ($1, $2, $3, 'finish', $4, $5, $6, $7)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(sprint_id)
            .bind(item_id)
            .bind(&item_key)
            .bind(&item_category)
            .bind(next_sprint_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;

            if let Some(next_id) = next_sprint_id {
                sqlx::query(
                    "UPDATE work_sprint_items
                     SET sprint_id = $3, updated_at = now()
                     WHERE org_id = $1 AND item_id = $2",
                )
                .bind(caller.org_id)
                .bind(item_id)
                .bind(next_id)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
            } else {
                sqlx::query(
                    "DELETE FROM work_sprint_items
                     WHERE org_id = $1 AND sprint_id = $2 AND item_id = $3",
                )
                .bind(caller.org_id)
                .bind(sprint_id)
                .bind(item_id)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
            }
        }
    }

    if carried_any && let Some(next_id) = next_sprint_id {
        sqlx::query(
            "UPDATE work_sprints SET version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(next_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let updated = sqlx::query(
        "UPDATE work_sprints
         SET status = 'finished', finished_at = now(), version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3 AND status = 'active'",
    )
    .bind(caller.org_id)
    .bind(sprint_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let result = load_sprint_detail(&mut tx, caller.org_id, sprint_id).await?;
    caller
        .audit(
            &mut tx,
            "work.sprint_finished",
            "work_sprint",
            sprint_id,
            serde_json::json!({ "projectId": project_id, "nextSprintId": next_sprint_id }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
