//! Outcome metrics, progress evaluation (P04 / SYS-11), and append-only observations.
use super::{
    can_read_product, can_read_project, check_len, emit_event,
    goals::{can_read_goal, require_goal_edit},
    non_empty_trimmed, parse_date_opt, parse_date_req, require_active_internal,
    require_product_contribute,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Default, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct ListMetricsQuery {
    pub feature_id: Option<String>,
    pub project_id: Option<String>,
    pub key_result_id: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewMetric {
    pub name: String,
    pub unit: String,
    pub direction: String,
    pub baseline: f64,
    pub target: f64,
    pub owner_id: Option<String>,
    #[serde(default)]
    pub window_label: String,
    pub review_on: Option<String>,
    #[serde(default = "default_source_kind")]
    pub source_kind: String,
    pub source_ref: Option<String>,
    pub feature_id: Option<String>,
    pub project_id: Option<String>,
    pub key_result_id: Option<String>,
    pub release_id: Option<String>,
}

fn default_source_kind() -> String {
    "manual".to_owned()
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewObservation {
    pub value: f64,
    pub observed_on: String,
    #[serde(default = "default_source_kind")]
    pub source_kind: String,
    pub source_ref: Option<String>,
    #[serde(default)]
    pub learning: String,
    pub supersedes_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MetricObservation {
    pub id: String,
    pub metric_id: String,
    pub value: f64,
    pub observed_on: String,
    pub recorded_at: String,
    pub source_kind: String,
    pub source_ref: Option<String>,
    pub recorded_by: String,
    pub learning: String,
    pub supersedes_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MetricDetail {
    pub id: String,
    pub name: String,
    pub unit: String,
    pub direction: String,
    pub baseline: f64,
    pub target: f64,
    pub owner_id: String,
    pub window_label: String,
    pub review_on: Option<String>,
    pub source_kind: String,
    pub source_ref: Option<String>,
    pub feature_id: Option<String>,
    pub project_id: Option<String>,
    pub key_result_id: Option<String>,
    pub release_id: Option<String>,
    pub status: String,
    pub latest_value: Option<f64>,
    pub latest_observed_on: Option<String>,
    pub absolute_delta: Option<f64>,
    pub relative_progress_percent: Option<f64>,
    pub clamped_progress_percent: Option<f64>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, PartialEq)]
pub(crate) struct MetricEvaluation {
    pub status: &'static str,
    pub absolute_delta: Option<f64>,
    pub relative_progress_percent: Option<f64>,
    pub clamped_progress_percent: Option<f64>,
}

/// Evaluates metric progress and status per P04 and SYS-11:
/// - Distinguishes missing observation (`pending`) from `0.0`.
/// - Avoids division by zero when `baseline == target` (returns `None` for relative progress).
/// - Preserves raw `relative_progress_percent` and clamps `clamped_progress_percent` to `0.0..=100.0`.
#[must_use]
pub(crate) fn evaluate_metric(
    direction: &str,
    baseline: f64,
    target: f64,
    latest: Option<f64>,
) -> MetricEvaluation {
    let Some(actual) = latest else {
        return MetricEvaluation {
            status: "pending",
            absolute_delta: None,
            relative_progress_percent: None,
            clamped_progress_percent: None,
        };
    };
    let met = match direction {
        "lower_is_better" => actual <= target,
        _ => actual >= target,
    };
    let status = if met { "met" } else { "missed" };
    let absolute_delta = Some(actual - baseline);
    let denom = target - baseline;
    if denom.abs() < f64::EPSILON {
        return MetricEvaluation {
            status,
            absolute_delta,
            relative_progress_percent: None,
            clamped_progress_percent: None,
        };
    }
    let raw = ((actual - baseline) / denom) * 100.0;
    let clamped = raw.clamp(0.0, 100.0);
    MetricEvaluation {
        status,
        absolute_delta,
        relative_progress_percent: Some(raw),
        clamped_progress_percent: Some(clamped),
    }
}

pub(crate) fn validate_unit_value(unit: &str, value: f64, field: &str) -> Result<()> {
    if !value.is_finite() {
        return Err(invalid(field));
    }
    match unit {
        "proportion_percent" if !(0.0..=100.0).contains(&value) => Err(invalid(field)),
        "count" | "days" | "hours" if value < 0.0 => Err(invalid(field)),
        "number" | "percent" | "currency" | "proportion_percent" | "count" | "days" | "hours" => {
            Ok(())
        }
        _ => Err(invalid("/unit")),
    }
}

const OBS_FIELDS: &str = "id::text, metric_id::text, value, to_char(observed_on,'YYYY-MM-DD') AS observed_on, \
    to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recorded_at, \
    source_kind, source_ref, recorded_by::text, learning, supersedes_id::text";

#[derive(sqlx::FromRow)]
pub(crate) struct MetricRow {
    pub id: Uuid,
    pub name: String,
    pub unit: String,
    pub direction: String,
    pub baseline: f64,
    pub target: f64,
    pub owner_id: String,
    pub window_label: String,
    pub review_on: Option<String>,
    pub source_kind: String,
    pub source_ref: Option<String>,
    pub feature_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub key_result_id: Option<Uuid>,
    pub release_id: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) const METRIC_SELECT: &str = "m.id, m.name, m.unit, m.direction, m.baseline, m.target, \
    m.owner_id::text, m.window_label, to_char(m.review_on,'YYYY-MM-DD') AS review_on, \
    m.source_kind, m.source_ref, m.feature_id, m.project_id, m.key_result_id, \
    m.release_id::text, m.version, \
    to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
    to_char(m.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

pub(crate) async fn can_read_metric(
    conn: &mut PgConnection,
    caller: &Caller,
    row: &MetricRow,
) -> Result<bool> {
    if let Some(fid) = row.feature_id {
        let prod_id: Option<Uuid> =
            sqlx::query_scalar("SELECT product_id FROM features WHERE org_id=$1 AND id=$2")
                .bind(caller.org_id)
                .bind(fid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?;
        return match prod_id {
            Some(pid) => can_read_product(conn, caller, pid).await,
            None => Ok(false),
        };
    }
    if let Some(pid) = row.project_id {
        return can_read_project(conn, caller, pid).await;
    }
    if let Some(kr_id) = row.key_result_id {
        let goal_id: Option<Uuid> =
            sqlx::query_scalar("SELECT goal_id FROM key_results WHERE org_id=$1 AND id=$2")
                .bind(caller.org_id)
                .bind(kr_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?;
        return match goal_id {
            Some(gid) => can_read_goal(conn, caller, gid).await,
            None => Ok(false),
        };
    }
    Ok(false)
}

/// Recording is limited to active internal metric owners and the scope's lead or allowed manager.
/// For key-result metrics, the metric owner, key result owner, goal owner, or org admin may record
/// while the goal is open; the goal row is locked `FOR UPDATE` so a concurrent close cannot race.
async fn require_observation_writer(
    conn: &mut PgConnection,
    caller: &Caller,
    metric: &MetricRow,
) -> Result<()> {
    if caller.is_guest() {
        return Err(denied());
    }
    if let Some(key_result_id) = metric.key_result_id {
        let row: Option<(Uuid, Uuid, String)> = sqlx::query_as(
            "SELECT kr.owner_id, g.owner_id, g.status
             FROM key_results kr
             JOIN goals g ON g.org_id=kr.org_id AND g.id=kr.goal_id
             WHERE kr.org_id=$1 AND kr.id=$2
             FOR UPDATE OF g",
        )
        .bind(caller.org_id)
        .bind(key_result_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
        let (kr_owner, goal_owner, goal_status) = row.ok_or_else(missing)?;
        let is_metric_owner = metric.owner_id == caller.user_id.to_string();
        if !is_metric_owner
            && kr_owner != caller.user_id
            && goal_owner != caller.user_id
            && !caller.is_org_admin()
        {
            return Err(denied());
        }
        if goal_status == "closed" {
            return Err(conflict());
        }
        return Ok(());
    }
    if metric.owner_id != caller.user_id.to_string() {
        if let Some(project_id) = metric.project_id {
            let sql = format!(
                "SELECT (p.lead_id=$2 OR $3 OR (p.visibility <> 'private' AND EXISTS(
                    SELECT 1 FROM teams WHERE org_id=$1 AND id=p.owner_team_id AND lead_id=$2
                 ))) AS is_manager
                 FROM task_projects p WHERE p.org_id=$1 AND p.id=$5 AND {}",
                access::PROJECT_READ
            );
            let is_manager: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(project_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?
                .ok_or_else(missing)?;
            if !is_manager {
                return Err(denied());
            }
        } else if let Some(feature_id) = metric.feature_id {
            let sql = format!(
                "SELECT (f.owner_id=$2 OR p.owner_id=$2 OR $3) AS is_manager
                 FROM features f
                 JOIN products p ON p.org_id=f.org_id AND p.id=f.product_id
                 WHERE f.org_id=$1 AND f.id=$5 AND {}",
                access::PRODUCT_READ
            );
            let is_manager: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(feature_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?
                .ok_or_else(missing)?;
            if !is_manager {
                return Err(denied());
            }
        } else {
            return Err(denied());
        }
    }
    if let Some(project_id) = metric.project_id {
        let state: String =
            sqlx::query_scalar("SELECT state FROM task_projects WHERE org_id=$1 AND id=$2")
                .bind(caller.org_id)
                .bind(project_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?
                .ok_or_else(missing)?;
        if state == "archived" {
            return Err(conflict());
        }
    } else if let Some(feature_id) = metric.feature_id {
        let archived: bool = sqlx::query_scalar(
            "SELECT p.is_archived FROM features f
             JOIN products p ON p.org_id=f.org_id AND p.id=f.product_id
             WHERE f.org_id=$1 AND f.id=$2",
        )
        .bind(caller.org_id)
        .bind(feature_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
        if archived {
            return Err(conflict());
        }
    }
    Ok(())
}

async fn hydrate_metric(
    conn: &mut PgConnection,
    org_id: Uuid,
    row: MetricRow,
) -> Result<MetricDetail> {
    let latest: Option<(f64, String)> = sqlx::query_as(
        "SELECT o.value, to_char(o.observed_on,'YYYY-MM-DD')
         FROM metric_observations o
         WHERE o.org_id=$1 AND o.metric_id=$2
           AND NOT EXISTS (
               SELECT 1 FROM metric_observations newer
               WHERE newer.org_id = o.org_id
                 AND newer.metric_id = o.metric_id
                 AND newer.supersedes_id = o.id
           )
         ORDER BY o.observed_on DESC, o.recorded_at DESC, o.id DESC LIMIT 1",
    )
    .bind(org_id)
    .bind(row.id)
    .fetch_optional(conn)
    .await
    .map_err(db)?;
    let (latest_value, latest_observed_on) = match latest {
        Some((v, d)) => (Some(v), Some(d)),
        None => (None, None),
    };
    let eval = evaluate_metric(&row.direction, row.baseline, row.target, latest_value);
    Ok(MetricDetail {
        id: row.id.to_string(),
        name: row.name,
        unit: row.unit,
        direction: row.direction,
        baseline: row.baseline,
        target: row.target,
        owner_id: row.owner_id,
        window_label: row.window_label,
        review_on: row.review_on,
        source_kind: row.source_kind,
        source_ref: row.source_ref,
        feature_id: row.feature_id.map(|u| u.to_string()),
        project_id: row.project_id.map(|u| u.to_string()),
        key_result_id: row.key_result_id.map(|u| u.to_string()),
        release_id: row.release_id,
        status: eval.status.to_owned(),
        latest_value,
        latest_observed_on,
        absolute_delta: eval.absolute_delta,
        relative_progress_percent: eval.relative_progress_percent,
        clamped_progress_percent: eval.clamped_progress_percent,
        version: row.version,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

pub async fn list_metrics(
    pool: &PgPool,
    caller: &Caller,
    query: ListMetricsQuery,
) -> Result<Page<MetricDetail>> {
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (mut cursor, limit) = page.bounds()?;
    let feature_id = query
        .feature_id
        .as_deref()
        .map(|s| parse_id(s, "featureId"))
        .transpose()?;
    let project_id = query
        .project_id
        .as_deref()
        .map(|s| parse_id(s, "projectId"))
        .transpose()?;
    let key_result_id = query
        .key_result_id
        .as_deref()
        .map(|s| parse_id(s, "keyResultId"))
        .transpose()?;
    let mut tx = begin(pool, caller, false).await?;
    let sql = format!(
        "SELECT {METRIC_SELECT} FROM metrics m
         WHERE m.org_id=$1
           AND ($2::uuid IS NULL OR m.feature_id=$2)
           AND ($3::uuid IS NULL OR m.project_id=$3)
           AND ($4::uuid IS NULL OR m.key_result_id=$4)
           AND m.id>$5
         ORDER BY m.id LIMIT $6"
    );
    let page_limit = usize::try_from(limit).unwrap_or_default();
    let batch = (limit + 1) * 4;
    let mut out = Vec::new();
    loop {
        let rows: Vec<MetricRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(feature_id)
            .bind(project_id)
            .bind(key_result_id)
            .bind(cursor)
            .bind(batch)
            .fetch_all(&mut *tx)
            .await
            .map_err(db)?;
        let fetched = rows.len();
        let Some(last_id) = rows.last().map(|row| row.id) else {
            break;
        };
        for row in rows {
            if can_read_metric(&mut tx, caller, &row).await? {
                out.push(hydrate_metric(&mut tx, caller.org_id, row).await?);
                if out.len() > page_limit {
                    break;
                }
            }
        }
        if out.len() > page_limit || i64::try_from(fetched).unwrap_or(i64::MAX) < batch {
            break;
        }
        cursor = last_id;
    }
    Ok(Page::new(out, limit, |m| m.id.clone()))
}

pub async fn get_metric(pool: &PgPool, caller: &Caller, metric_id: Uuid) -> Result<MetricDetail> {
    let mut tx = begin(pool, caller, false).await?;
    let sql = format!("SELECT {METRIC_SELECT} FROM metrics m WHERE m.org_id=$1 AND m.id=$2");
    let row: MetricRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(metric_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if !can_read_metric(&mut tx, caller, &row).await? {
        return Err(missing());
    }
    hydrate_metric(&mut tx, caller.org_id, row).await
}

pub async fn create_metric(
    pool: &PgPool,
    caller: &Caller,
    key: &str,
    input: NewMetric,
) -> Result<MetricDetail> {
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    let feature_id = input
        .feature_id
        .as_deref()
        .map(|s| parse_id(s, "/featureId"))
        .transpose()?;
    let project_id = input
        .project_id
        .as_deref()
        .map(|s| parse_id(s, "/projectId"))
        .transpose()?;
    let key_result_id = input
        .key_result_id
        .as_deref()
        .map(|s| parse_id(s, "/keyResultId"))
        .transpose()?;
    let owner_count = usize::from(feature_id.is_some())
        + usize::from(project_id.is_some())
        + usize::from(key_result_id.is_some());
    if owner_count != 1 {
        return Err(invalid("/featureId"));
    }
    let release_id = input
        .release_id
        .as_deref()
        .map(|s| parse_id(s, "/releaseId"))
        .transpose()?;
    if release_id.is_some() && feature_id.is_none() {
        return Err(invalid("/releaseId"));
    }

    if let Some(fid) = feature_id {
        let row: Option<(Uuid, Uuid)> =
            sqlx::query_as("SELECT product_id, owner_id FROM features WHERE org_id=$1 AND id=$2")
                .bind(caller.org_id)
                .bind(fid)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
        let (prod_id, f_owner) = row.ok_or_else(missing)?;
        if !can_read_product(&mut tx, caller, prod_id).await? {
            return Err(missing());
        }
        if f_owner != caller.user_id {
            access::product(&mut tx, caller, prod_id, true).await?;
        } else {
            require_product_contribute(&mut tx, caller, prod_id).await?;
        }
        if let Some(rid) = release_id {
            let rel: Option<(Uuid, String)> = sqlx::query_as(
                "SELECT product_id, status FROM product_releases WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(rid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?;
            let (rel_prod, rel_status) = rel.ok_or_else(missing)?;
            if rel_prod != prod_id {
                return Err(conflict());
            }
            let includes_feature: bool = if rel_status == "released" {
                sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM release_snapshot_features WHERE org_id=$1 AND release_id=$2 AND feature_id=$3)",
                )
                .bind(caller.org_id)
                .bind(rid)
                .bind(fid)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?
            } else {
                sqlx::query_scalar(
                    "SELECT EXISTS(
                        SELECT 1 FROM release_items ri
                        JOIN work_features wf ON wf.org_id=ri.org_id AND wf.item_id=ri.item_id
                        WHERE ri.org_id=$1 AND ri.release_id=$2 AND wf.feature_id=$3
                    )",
                )
                .bind(caller.org_id)
                .bind(rid)
                .bind(fid)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?
            };
            if !includes_feature {
                return Err(conflict());
            }
        }
    } else if let Some(pid) = project_id {
        let proj_sql = format!(
            "SELECT p.state, p.lead_id=$2 OR $3 OR (p.visibility <> 'private' AND EXISTS(
                SELECT 1 FROM teams WHERE org_id=$1 AND id=p.owner_team_id AND lead_id=$2
             )) FROM task_projects p WHERE p.org_id=$1 AND p.id=$5 AND {}",
            access::PROJECT_READ
        );
        let (state, is_mgr): (String, bool) = sqlx::query_as(AssertSqlSafe(proj_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(pid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        if !is_mgr {
            return Err(denied());
        }
        if state == "archived" {
            return Err(conflict());
        }
    } else if let Some(kr_id) = key_result_id {
        let goal_id: Uuid =
            sqlx::query_scalar("SELECT goal_id FROM key_results WHERE org_id=$1 AND id=$2")
                .bind(caller.org_id)
                .bind(kr_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?
                .ok_or_else(missing)?;
        let _ = require_goal_edit(&mut tx, caller, goal_id).await?;
    }

    let receipt = Receipt::new(caller, "/metrics", key, &input)?;
    if let Some(saved) = receipt.replay::<MetricDetail>(&mut tx).await? {
        return Ok(saved);
    }
    let name = non_empty_trimmed(&input.name, 160, "/name")?;
    if !matches!(
        input.direction.as_str(),
        "higher_is_better" | "lower_is_better"
    ) {
        return Err(invalid("/direction"));
    }
    validate_unit_value(&input.unit, input.baseline, "/baseline")?;
    validate_unit_value(&input.unit, input.target, "/target")?;
    check_len(&input.window_label, 120, "/windowLabel")?;
    if !matches!(input.source_kind.as_str(), "manual" | "base") {
        return Err(invalid("/sourceKind"));
    }
    if let Some(ref sref) = input.source_ref {
        check_len(sref, 200, "/sourceRef")?;
    }
    let review_on = parse_date_opt(input.review_on.as_deref(), "/reviewOn")?;
    let owner_id = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => caller.user_id,
    };

    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO metrics(
            id, org_id, name, unit, direction, baseline, target, owner_id, window_label,
            review_on, source_kind, source_ref, feature_id, project_id, key_result_id, release_id
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::text::date,$11,$12,$13,$14,$15,$16)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(name)
    .bind(&input.unit)
    .bind(&input.direction)
    .bind(input.baseline)
    .bind(input.target)
    .bind(owner_id)
    .bind(input.window_label.trim())
    .bind(review_on)
    .bind(&input.source_kind)
    .bind(input.source_ref)
    .bind(feature_id)
    .bind(project_id)
    .bind(key_result_id)
    .bind(release_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let sql = format!("SELECT {METRIC_SELECT} FROM metrics m WHERE m.org_id=$1 AND m.id=$2");
    let row: MetricRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = hydrate_metric(&mut tx, caller.org_id, row).await?;
    caller
        .audit(
            &mut tx,
            "work.metric_created",
            "metric",
            id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn list_observations(
    pool: &PgPool,
    caller: &Caller,
    metric_id: Uuid,
    page: PageQuery,
) -> Result<Page<MetricObservation>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let msql = format!("SELECT {METRIC_SELECT} FROM metrics m WHERE m.org_id=$1 AND m.id=$2");
    let metric: MetricRow = sqlx::query_as(AssertSqlSafe(msql.as_str()))
        .bind(caller.org_id)
        .bind(metric_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if !can_read_metric(&mut tx, caller, &metric).await? {
        return Err(missing());
    }
    let sql = format!(
        "SELECT {OBS_FIELDS} FROM metric_observations
         WHERE org_id=$1 AND metric_id=$2 AND id>$3 ORDER BY id LIMIT $4"
    );
    let rows: Vec<MetricObservation> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(metric_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(rows, limit, |o| o.id.clone()))
}

pub async fn record_observation(
    pool: &PgPool,
    caller: &Caller,
    metric_id: Uuid,
    key: &str,
    input: NewObservation,
) -> Result<MetricObservation> {
    let mut tx = begin(pool, caller, true).await?;
    let msql = format!("SELECT {METRIC_SELECT} FROM metrics m WHERE m.org_id=$1 AND m.id=$2");
    let metric: MetricRow = sqlx::query_as(AssertSqlSafe(msql.as_str()))
        .bind(caller.org_id)
        .bind(metric_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if !can_read_metric(&mut tx, caller, &metric).await? {
        return Err(missing());
    }
    require_observation_writer(&mut tx, caller, &metric).await?;

    let route = format!("/metrics/{metric_id}/observations");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<MetricObservation>(&mut tx).await? {
        return Ok(saved);
    }

    validate_unit_value(&metric.unit, input.value, "/value")?;
    let observed_on = parse_date_req(&input.observed_on, "/observedOn")?;
    if !matches!(input.source_kind.as_str(), "manual" | "base") {
        return Err(invalid("/sourceKind"));
    }
    if let Some(ref sref) = input.source_ref {
        check_len(sref, 200, "/sourceRef")?;
    }
    check_len(&input.learning, 4000, "/learning")?;
    let supersedes_id = input
        .supersedes_id
        .as_deref()
        .map(|s| parse_id(s, "/supersedesId"))
        .transpose()?;
    if let Some(sid) = supersedes_id {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM metric_observations WHERE org_id=$1 AND metric_id=$2 AND id=$3)",
        )
        .bind(caller.org_id)
        .bind(metric_id)
        .bind(sid)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if !exists {
            return Err(missing());
        }
    }

    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO metric_observations(
            id, org_id, metric_id, value, observed_on, source_kind, source_ref,
            recorded_by, learning, supersedes_id
         ) VALUES($1,$2,$3,$4,$5::text::date,$6,$7,$8,$9,$10)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(metric_id)
    .bind(input.value)
    .bind(&observed_on)
    .bind(&input.source_kind)
    .bind(input.source_ref)
    .bind(caller.user_id)
    .bind(input.learning.trim())
    .bind(supersedes_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let sql = format!("SELECT {OBS_FIELDS} FROM metric_observations WHERE org_id=$1 AND id=$2");
    let result: MetricObservation = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    emit_event(
        &mut tx,
        caller.org_id,
        "metric.recorded",
        "metric",
        metric_id,
        serde_json::json!({
            "metricId": metric_id.to_string(),
            "observationId": id.to_string(),
            "observedOn": observed_on,
        }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "metric.recorded",
            "metric_observation",
            id,
            serde_json::json!({ "metricId": metric_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sys11_metric_progress_rules() {
        let down = evaluate_metric("lower_is_better", 12.0, 6.0, Some(8.0));
        assert_eq!(down.status, "missed");
        assert_eq!(down.absolute_delta, Some(-4.0));
        let pct = down.relative_progress_percent.unwrap_or(-1.0);
        assert!((pct - 66.666_666_666_666_67).abs() < 1e-6);

        let equal = evaluate_metric("lower_is_better", 0.0, 0.0, Some(0.0));
        assert_eq!(equal.status, "met");
        assert_eq!(equal.absolute_delta, Some(0.0));
        assert_eq!(equal.relative_progress_percent, None);
        assert_eq!(equal.clamped_progress_percent, None);

        let empty = evaluate_metric("higher_is_better", 8.0, 12.0, None);
        assert_eq!(empty.status, "pending");
        assert_eq!(empty.absolute_delta, None);
        assert_eq!(empty.relative_progress_percent, None);

        let over = evaluate_metric("higher_is_better", 8.0, 12.0, Some(14.0));
        assert_eq!(over.status, "met");
        assert_eq!(over.relative_progress_percent, Some(150.0));
        assert_eq!(over.clamped_progress_percent, Some(100.0));
    }

    #[test]
    fn unit_bounds_validation() {
        assert!(validate_unit_value("proportion_percent", 0.0, "/value").is_ok());
        assert!(validate_unit_value("proportion_percent", 100.0, "/value").is_ok());
        assert!(validate_unit_value("proportion_percent", -1.0, "/value").is_err());
        assert!(validate_unit_value("proportion_percent", 101.0, "/value").is_err());
        assert!(validate_unit_value("days", -0.5, "/value").is_err());
        assert!(validate_unit_value("number", -5.0, "/value").is_ok());
        assert!(validate_unit_value("percent", -2.5, "/value").is_ok());
        assert!(validate_unit_value("number", f64::NAN, "/value").is_err());
    }
}
