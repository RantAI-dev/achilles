//! Project risk register with owner/lead resolution and written resolution notes.
use super::{
    project_access, user_can_read_project, validate_date, validate_opt_date, validate_text,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRisk {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub owner_id: String,
    pub severity: String,
    pub mitigation: String,
    pub target_on: Option<String>,
    pub status: String,
    pub resolution_note: String,
    pub resolved_by: Option<String>,
    pub resolved_at: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewRisk {
    pub title: String,
    pub owner_id: String,
    pub severity: String,
    #[serde(default)]
    pub mitigation: String,
    pub target_on: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchRisk {
    pub expected_version: i64,
    pub title: Option<String>,
    pub owner_id: Option<String>,
    pub severity: Option<String>,
    pub mitigation: Option<String>,
    pub target_on: Option<String>,
    pub status: Option<String>,
    pub resolution_note: Option<String>,
}

const RISK_COLS: &str = "
    id::text, project_id::text, title, owner_id::text, severity, mitigation,
    to_char(target_on, 'YYYY-MM-DD') AS target_on,
    status, resolution_note, resolved_by::text,
    to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS resolved_at,
    version,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

#[derive(sqlx::FromRow)]
struct RiskRow {
    id: String,
    project_id: String,
    title: String,
    owner_id: String,
    severity: String,
    mitigation: String,
    target_on: Option<String>,
    status: String,
    resolution_note: String,
    resolved_by: Option<String>,
    resolved_at: Option<String>,
    version: i64,
    created_at: String,
    updated_at: String,
}

impl From<RiskRow> for ProjectRisk {
    fn from(r: RiskRow) -> Self {
        Self {
            id: r.id,
            project_id: r.project_id,
            title: r.title,
            owner_id: r.owner_id,
            severity: r.severity,
            mitigation: r.mitigation,
            target_on: r.target_on,
            status: r.status,
            resolution_note: r.resolution_note,
            resolved_by: r.resolved_by,
            resolved_at: r.resolved_at,
            version: r.version,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

pub async fn list_risks(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    page: PageQuery,
) -> Result<Page<ProjectRisk>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = project_access(&mut tx, caller, project_id).await?;
    let sql = format!(
        "SELECT {RISK_COLS} FROM project_risks
         WHERE org_id = $1 AND project_id = $2 AND id > $3
         ORDER BY id ASC LIMIT $4"
    );
    let rows: Vec<RiskRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(
        rows.into_iter().map(ProjectRisk::from).collect(),
        limit,
        |r| r.id.clone(),
    ))
}

pub async fn create_risk(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: NewRisk,
) -> Result<ProjectRisk> {
    let mut tx = begin(pool, caller, true).await?;
    access::project(&mut tx, caller, project_id, true).await?;

    let route = format!("/projects/{project_id}/risks");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectRisk>(&mut tx).await? {
        return Ok(saved);
    }

    let title = validate_text(&input.title, "/title", 1, 160)?;
    let owner_id = parse_id(&input.owner_id, "/ownerId")?;
    if !user_can_read_project(&mut tx, caller.org_id, owner_id, project_id).await? {
        return Err(invalid("/ownerId"));
    }
    if !matches!(input.severity.as_str(), "low" | "medium" | "high") {
        return Err(invalid("/severity"));
    }
    let target_on = validate_opt_date(input.target_on.as_deref(), "/targetOn")?;
    let mitigation = input.mitigation.trim();
    if mitigation.chars().count() > 2000 {
        return Err(invalid("/mitigation"));
    }

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO project_risks(id, org_id, project_id, title, owner_id, severity, mitigation, target_on)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::date)
         RETURNING {RISK_COLS}"
    );
    let row: RiskRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(caller.org_id)
        .bind(project_id)
        .bind(&title)
        .bind(owner_id)
        .bind(&input.severity)
        .bind(mitigation)
        .bind(target_on)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = ProjectRisk::from(row);
    caller
        .audit(
            &mut tx,
            "work.project_risk_created",
            "project_risk",
            id,
            serde_json::json!({ "projectId": project_id, "severity": input.severity }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

#[derive(sqlx::FromRow)]
struct CurrentRisk {
    version: i64,
    title: String,
    owner_id: Uuid,
    severity: String,
    mitigation: String,
    target_on: Option<String>,
    status: String,
    resolution_note: String,
}

pub async fn update_risk(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    risk_id: Uuid,
    input: PatchRisk,
) -> Result<ProjectRisk> {
    let mut tx = begin(pool, caller, true).await?;
    let proj = project_access(&mut tx, caller, project_id).await?;
    if proj.state != "active" {
        return Err(conflict());
    }

    let current: Option<CurrentRisk> = sqlx::query_as(
        "SELECT version, title, owner_id, severity, mitigation,
                to_char(target_on, 'YYYY-MM-DD') AS target_on, status, resolution_note
         FROM project_risks WHERE org_id = $1 AND project_id = $2 AND id = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(risk_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let CurrentRisk {
        version,
        title: cur_title,
        owner_id: cur_owner,
        severity: cur_sev,
        mitigation: cur_mit,
        target_on: cur_target,
        status: cur_status,
        resolution_note: cur_res,
    } = current.ok_or_else(missing)?;

    if !proj.is_manager && cur_owner != caller.user_id {
        return Err(denied());
    }
    if caller.is_guest() {
        return Err(denied());
    }
    if version != input.expected_version {
        return Err(conflict());
    }

    let title = match input.title.as_deref() {
        Some(v) => validate_text(v, "/title", 1, 160)?,
        None => cur_title,
    };
    let owner_id = match input.owner_id.as_deref() {
        Some(v) => {
            let oid = parse_id(v, "/ownerId")?;
            if !user_can_read_project(&mut tx, caller.org_id, oid, project_id).await? {
                return Err(invalid("/ownerId"));
            }
            oid
        }
        None => cur_owner,
    };
    let severity = match input.severity.as_deref() {
        Some(s @ ("low" | "medium" | "high")) => s.to_owned(),
        Some(_) => return Err(invalid("/severity")),
        None => cur_sev,
    };
    let mitigation = match input.mitigation.as_deref() {
        Some(m) => {
            let t = m.trim();
            if t.chars().count() > 2000 {
                return Err(invalid("/mitigation"));
            }
            t.to_owned()
        }
        None => cur_mit,
    };
    let target_on = match input.target_on.as_deref() {
        Some(d) => Some(validate_date(d, "/targetOn")?.to_owned()),
        None => cur_target,
    };
    let status = match input.status.as_deref() {
        Some(s @ ("open" | "mitigated" | "accepted" | "resolved")) => s.to_owned(),
        Some(_) => return Err(invalid("/status")),
        None => cur_status,
    };
    let resolution_note = match input.resolution_note.as_deref() {
        Some(n) => {
            let t = n.trim();
            if t.chars().count() > 2000 {
                return Err(invalid("/resolutionNote"));
            }
            t.to_owned()
        }
        None => cur_res,
    };
    if matches!(status.as_str(), "resolved" | "accepted") && resolution_note.is_empty() {
        return Err(invalid("/resolutionNote"));
    }

    let resolved_by = if matches!(status.as_str(), "resolved" | "accepted") {
        Some(caller.user_id)
    } else {
        None
    };

    let sql = format!(
        "UPDATE project_risks
         SET title = $4, owner_id = $5, severity = $6, mitigation = $7,
             target_on = $8::text::date, status = $9, resolution_note = $10,
             resolved_by = $11,
             resolved_at = CASE WHEN $9 IN ('resolved', 'accepted') THEN COALESCE(resolved_at, now()) ELSE NULL END,
             version = version + 1, updated_at = now()
         WHERE org_id = $1 AND project_id = $2 AND id = $3 AND version = $12
         RETURNING {RISK_COLS}"
    );
    let row: RiskRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(project_id)
        .bind(risk_id)
        .bind(&title)
        .bind(owner_id)
        .bind(&severity)
        .bind(&mitigation)
        .bind(&target_on)
        .bind(&status)
        .bind(&resolution_note)
        .bind(resolved_by)
        .bind(input.expected_version)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?;
    caller
        .audit(
            &mut tx,
            "work.project_risk_updated",
            "project_risk",
            risk_id,
            serde_json::json!({ "projectId": project_id, "status": status }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(ProjectRisk::from(row))
}
