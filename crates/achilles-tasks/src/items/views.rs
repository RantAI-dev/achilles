//! Saved work views CRUD (`/v1/work-views`).
use crate::{
    Caller, Page, PageQuery, Result, begin, conflict, db, denied, invalid,
    items::{
        ALLOWED_GROUP_BY, ALLOWED_LAYOUTS, parse_sort,
        types::{NewWorkView, PatchWorkView, SavedWorkView},
    },
    missing, parse_id,
    receipt::Receipt,
};
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgPool, types::Json};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

const ALLOWED_FILTER_KEYS: &[&str] = &[
    "q",
    "explorer",
    "projectId",
    "productId",
    "featureId",
    "teamId",
    "assigneeId",
    "typeId",
    "typeKey",
    "category",
    "priority",
    "sprintId",
    "source",
    "label",
    "dueFromOn",
    "dueToOn",
    "isBlocked",
    "isUnassigned",
    "isUnassignedToProject",
    "isUnassignedToTeam",
    "archive",
];

fn validate_view_filters(filters: &Map<String, Value>, field: &str) -> Result<()> {
    // Saved views store local filters only; global focus must not be frozen inside a saved view (C05).
    for key in filters.keys() {
        if key == "explorer" && !super::explorer::valid(&filters[key]) {
            return Err(invalid(&format!("{field}/explorer")));
        }
        if key == "focusKind" || key == "focusId" || !ALLOWED_FILTER_KEYS.contains(&key.as_str()) {
            return Err(invalid(&format!("{field}/{key}")));
        }
    }
    Ok(())
}

fn validate_view_name(raw: &str, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if !(1..=120).contains(&len) {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

fn validate_layout(raw: &str, field: &str) -> Result<()> {
    if ALLOWED_LAYOUTS.contains(&raw) {
        Ok(())
    } else {
        Err(invalid(field))
    }
}

fn validate_group_by(raw: Option<&str>, field: &str) -> Result<()> {
    if let Some(g) = raw
        && !ALLOWED_GROUP_BY.contains(&g)
    {
        return Err(invalid(field));
    }
    Ok(())
}

fn validate_columns(columns: &[String], field: &str) -> Result<Vec<String>> {
    if columns.len() > 30 {
        return Err(invalid(field));
    }
    let mut out = Vec::with_capacity(columns.len());
    for raw in columns {
        let trimmed = raw.trim();
        let len = trimmed.chars().count();
        if !(1..=60).contains(&len) {
            return Err(invalid(field));
        }
        if !out.iter().any(|c: &String| c == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    Ok(out)
}

#[derive(sqlx::FromRow)]
struct ViewRow {
    id: String,
    owner_id: String,
    name: String,
    filters: Json<Value>,
    sort: String,
    layout: String,
    group_by: Option<String>,
    columns: Vec<String>,
    schema_version: i32,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl From<ViewRow> for SavedWorkView {
    fn from(r: ViewRow) -> Self {
        let filters = match r.filters.0 {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        Self {
            id: r.id,
            owner_id: r.owner_id,
            name: r.name,
            filters,
            sort: r.sort,
            layout: r.layout,
            group_by: r.group_by,
            columns: r.columns,
            schema_version: r.schema_version,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

/// Lists saved views owned by the caller in the active org.
pub async fn list_views(
    pool: &PgPool,
    caller: &Caller,
    page: PageQuery,
) -> Result<Page<SavedWorkView>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let sql = format!(
        "SELECT id::text, owner_id::text, name, filters, sort, layout, group_by, columns,
            schema_version, version,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
         FROM saved_work_views
         WHERE org_id = $1 AND owner_id = $2 AND id > $3
         ORDER BY id
         LIMIT $4"
    );
    let rows: Vec<ViewRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    Ok(Page::new(
        rows.into_iter().map(SavedWorkView::from).collect(),
        limit,
        |v| v.id.clone(),
    ))
}

/// Loads one saved view owned by the caller.
pub async fn get_view(pool: &PgPool, caller: &Caller, id: Uuid) -> Result<SavedWorkView> {
    let mut tx = begin(pool, caller, false).await?;
    let sql = format!(
        "SELECT id::text, owner_id::text, name, filters, sort, layout, group_by, columns,
            schema_version, version,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
         FROM saved_work_views
         WHERE org_id = $1 AND owner_id = $2 AND id = $3"
    );
    let row: ViewRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    Ok(SavedWorkView::from(row))
}

/// Creates a saved work view for the caller.
pub async fn create_view(
    pool: &PgPool,
    caller: &Caller,
    idempotency_key: Option<&str>,
    input: NewWorkView,
) -> Result<SavedWorkView> {
    let name = validate_view_name(&input.name, "/name")?;
    validate_view_filters(&input.filters, "/filters")?;
    let _ = parse_sort(&input.sort, "/sort")?;
    validate_layout(&input.layout, "/layout")?;
    validate_group_by(input.group_by.as_deref(), "/groupBy")?;
    let columns = validate_columns(&input.columns, "/columns")?;

    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, "/work-views", k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<SavedWorkView>(&mut tx).await?
    {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM saved_work_views WHERE org_id = $1 AND owner_id = $2 AND id = $3)",
        )
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(parse_id(&saved.id, "id")?)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if !exists {
            return Err(missing());
        }
        return Ok(saved);
    }
    if caller.is_guest() {
        return Err(denied());
    }

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO saved_work_views (id, org_id, owner_id, name, filters, sort, layout, group_by, columns)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id::text, owner_id::text, name, filters, sort, layout, group_by, columns,
            schema_version, version,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at"
    );
    let row: ViewRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(&name)
        .bind(Json(Value::Object(input.filters)))
        .bind(&input.sort)
        .bind(&input.layout)
        .bind(&input.group_by)
        .bind(&columns)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let view = SavedWorkView::from(row);

    caller
        .audit(
            &mut tx,
            "work.view_created",
            "work_view",
            id,
            serde_json::json!({}),
        )
        .await?;
    if let Some(ref r) = receipt {
        r.save(&mut tx, &view).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(view)
}

/// Updates a saved work view owned by the caller with optimistic locking (`expectedVersion`).
pub async fn patch_view(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    input: PatchWorkView,
) -> Result<SavedWorkView> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    if input.name.is_none()
        && input.filters.is_none()
        && input.sort.is_none()
        && input.layout.is_none()
        && input.group_by.is_none()
        && input.columns.is_none()
    {
        return Err(invalid("/"));
    }
    let next_name = input
        .name
        .as_deref()
        .map(|n| validate_view_name(n, "/name"))
        .transpose()?;
    if let Some(ref filters) = input.filters {
        validate_view_filters(filters, "/filters")?;
    }
    if let Some(ref sort) = input.sort {
        let _ = parse_sort(sort, "/sort")?;
    }
    if let Some(ref layout) = input.layout {
        validate_layout(layout, "/layout")?;
    }
    if let Some(ref group_by) = input.group_by {
        validate_group_by(group_by.as_deref(), "/groupBy")?;
    }
    let next_columns = input
        .columns
        .as_deref()
        .map(|c| validate_columns(c, "/columns"))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }

    let existing: ViewRow = sqlx::query_as(AssertSqlSafe(
        format!(
            "SELECT id::text, owner_id::text, name, filters, sort, layout, group_by, columns,
                schema_version, version,
                to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
                to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
             FROM saved_work_views
             WHERE org_id = $1 AND owner_id = $2 AND id = $3
             FOR UPDATE"
        )
        .as_str(),
    ))
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;

    if existing.version != input.expected_version {
        return Err(conflict());
    }

    let final_name = next_name.unwrap_or(existing.name);
    let final_filters = match input.filters {
        Some(f) => Value::Object(f),
        None => existing.filters.0,
    };
    let final_sort = input.sort.unwrap_or(existing.sort);
    let final_layout = input.layout.unwrap_or(existing.layout);
    let final_group_by = match input.group_by {
        Some(g) => g,
        None => existing.group_by,
    };
    let final_columns = next_columns.unwrap_or(existing.columns);

    let sql = format!(
        "UPDATE saved_work_views
         SET name = $4, filters = $5, sort = $6, layout = $7, group_by = $8, columns = $9,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND owner_id = $2 AND id = $3 AND version = $10
         RETURNING id::text, owner_id::text, name, filters, sort, layout, group_by, columns,
            schema_version, version,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at"
    );
    let updated: ViewRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(id)
        .bind(&final_name)
        .bind(Json(final_filters))
        .bind(&final_sort)
        .bind(&final_layout)
        .bind(&final_group_by)
        .bind(&final_columns)
        .bind(input.expected_version)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?;

    caller
        .audit(
            &mut tx,
            "work.view_updated",
            "work_view",
            id,
            serde_json::json!({}),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(SavedWorkView::from(updated))
}

/// Deletes a saved work view owned by the caller.
pub async fn delete_view(
    pool: &PgPool,
    caller: &Caller,
    id: Uuid,
    expected_version: Option<i64>,
) -> Result<()> {
    if expected_version.is_some_and(|v| v <= 0) {
        return Err(invalid("expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }

    let version: i64 = sqlx::query_scalar(
        "SELECT version FROM saved_work_views
         WHERE org_id = $1 AND owner_id = $2 AND id = $3 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;

    if expected_version.is_some_and(|v| v != version) {
        return Err(conflict());
    }

    sqlx::query("DELETE FROM saved_work_views WHERE org_id = $1 AND owner_id = $2 AND id = $3")
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

    caller
        .audit(
            &mut tx,
            "work.view_deleted",
            "work_view",
            id,
            serde_json::json!({}),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(())
}
