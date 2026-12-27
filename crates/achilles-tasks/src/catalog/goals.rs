//! Goals, key results, and initiatives with non-averaged outcome evaluation.
use super::{
    can_read_product, can_read_project, check_len, metrics::evaluate_metric, non_empty_trimmed,
    parse_date_req, parse_unique_ids, require_active_internal,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewKeyResultInput {
    pub title: String,
    pub owner_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewGoal {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub period_label: String,
    pub starts_on: String,
    pub ends_on: String,
    pub owner_id: Option<String>,
    #[serde(default = "default_goal_status")]
    pub status: String,
    #[serde(default)]
    pub key_results: Vec<NewKeyResultInput>,
    #[serde(default)]
    pub product_ids: Vec<String>,
    #[serde(default)]
    pub project_ids: Vec<String>,
}

fn default_goal_status() -> String {
    "draft".to_owned()
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateGoal {
    pub expected_version: i64,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub add_key_results: Option<Vec<NewKeyResultInput>>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct KeyResultDetail {
    pub id: String,
    pub goal_id: String,
    pub title: String,
    pub owner_id: String,
    pub outcome_status: String,
    pub version: i64,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GoalDetail {
    pub id: String,
    pub title: String,
    pub description: String,
    pub period_label: String,
    pub starts_on: String,
    pub ends_on: String,
    pub owner_id: String,
    pub status: String,
    pub outcome_status: String,
    pub key_results: Vec<KeyResultDetail>,
    pub product_ids: Vec<String>,
    pub project_ids: Vec<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewInitiative {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub owner_id: Option<String>,
    #[serde(default = "default_init_status")]
    pub status: String,
    #[serde(default)]
    pub goal_ids: Vec<String>,
    #[serde(default)]
    pub product_ids: Vec<String>,
    #[serde(default)]
    pub project_ids: Vec<String>,
}

fn default_init_status() -> String {
    "planned".to_owned()
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitiativeDetail {
    pub id: String,
    pub title: String,
    pub description: String,
    pub owner_id: String,
    pub status: String,
    pub goal_ids: Vec<String>,
    pub product_ids: Vec<String>,
    pub project_ids: Vec<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) async fn can_read_goal(
    conn: &mut PgConnection,
    caller: &Caller,
    goal_id: Uuid,
) -> Result<bool> {
    if caller.is_guest() {
        return Ok(false);
    }
    let owner: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM goals WHERE org_id=$1 AND id=$2")
            .bind(caller.org_id)
            .bind(goal_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?;
    let Some(owner_id) = owner else {
        return Ok(false);
    };
    if owner_id == caller.user_id {
        return Ok(true);
    }
    let prod_ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT product_id FROM goal_products WHERE org_id=$1 AND goal_id=$2")
            .bind(caller.org_id)
            .bind(goal_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db)?;
    let proj_ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT project_id FROM goal_projects WHERE org_id=$1 AND goal_id=$2")
            .bind(caller.org_id)
            .bind(goal_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db)?;
    if prod_ids.is_empty() && proj_ids.is_empty() {
        return Ok(true);
    }
    for pid in prod_ids {
        if can_read_product(&mut *conn, caller, pid).await? {
            return Ok(true);
        }
    }
    for pid in proj_ids {
        if can_read_project(&mut *conn, caller, pid).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) async fn can_read_initiative(
    conn: &mut PgConnection,
    caller: &Caller,
    initiative_id: Uuid,
) -> Result<bool> {
    if caller.is_guest() {
        return Ok(false);
    }
    let owner: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM initiatives WHERE org_id=$1 AND id=$2")
            .bind(caller.org_id)
            .bind(initiative_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?;
    let Some(owner_id) = owner else {
        return Ok(false);
    };
    if owner_id == caller.user_id {
        return Ok(true);
    }
    let goal_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT goal_id FROM initiative_goals WHERE org_id=$1 AND initiative_id=$2",
    )
    .bind(caller.org_id)
    .bind(initiative_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let product_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT product_id FROM initiative_products WHERE org_id=$1 AND initiative_id=$2",
    )
    .bind(caller.org_id)
    .bind(initiative_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let project_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT project_id FROM initiative_projects WHERE org_id=$1 AND initiative_id=$2",
    )
    .bind(caller.org_id)
    .bind(initiative_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    if goal_ids.is_empty() && product_ids.is_empty() && project_ids.is_empty() {
        return Ok(true);
    }
    for goal_id in goal_ids {
        if can_read_goal(&mut *conn, caller, goal_id).await? {
            return Ok(true);
        }
    }
    for product_id in product_ids {
        if can_read_product(&mut *conn, caller, product_id).await? {
            return Ok(true);
        }
    }
    for project_id in project_ids {
        if can_read_project(&mut *conn, caller, project_id).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn compute_kr_status(
    conn: &mut PgConnection,
    org_id: Uuid,
    kr_id: Uuid,
    period_ended: bool,
) -> Result<String> {
    let rows: Vec<(Uuid, String, f64, f64)> = sqlx::query_as(
        "SELECT id, direction, baseline, target FROM metrics WHERE org_id=$1 AND key_result_id=$2",
    )
    .bind(org_id)
    .bind(kr_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    if rows.is_empty() {
        return Ok("pending".to_owned());
    }
    let mut all_met = true;
    let mut any_pending = false;
    let mut any_missed = false;
    for (mid, dir, base, tgt) in rows {
        let latest: Option<f64> = sqlx::query_scalar(
            "SELECT o.value FROM metric_observations o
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
        .bind(mid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
        let eval = evaluate_metric(&dir, base, tgt, latest);
        match eval.status {
            "met" => {}
            "pending" => {
                all_met = false;
                any_pending = true;
            }
            _ => {
                all_met = false;
                any_missed = true;
            }
        }
    }
    if all_met {
        Ok("met".to_owned())
    } else if period_ended && any_missed {
        Ok("missed".to_owned())
    } else if any_pending {
        Ok("pending".to_owned())
    } else {
        Ok("missed".to_owned())
    }
}

async fn hydrate_goal(
    conn: &mut PgConnection,
    caller: &Caller,
    goal_id: Uuid,
) -> Result<GoalDetail> {
    let row: (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        bool,
        i64,
        String,
        String,
    ) = sqlx::query_as(
        "SELECT title, description, period_label, to_char(starts_on,'YYYY-MM-DD'), \
                to_char(ends_on,'YYYY-MM-DD'), owner_id::text, status, (ends_on < CURRENT_DATE), \
                version, \
                to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM goals WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(goal_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    let period_ended = row.7;
    let kr_rows: Vec<(Uuid, String, String, i64)> = sqlx::query_as(
        "SELECT id, title, owner_id::text, version FROM key_results WHERE org_id=$1 AND goal_id=$2 ORDER BY id",
    )
    .bind(caller.org_id)
    .bind(goal_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let mut key_results = Vec::with_capacity(kr_rows.len());
    let mut all_met = !kr_rows.is_empty();
    let mut any_pending = false;
    let mut any_missed = false;
    for (kr_id, kr_title, kr_owner, kr_ver) in kr_rows {
        let st = compute_kr_status(&mut *conn, caller.org_id, kr_id, period_ended).await?;
        match st.as_str() {
            "met" => {}
            "pending" => {
                all_met = false;
                any_pending = true;
            }
            _ => {
                all_met = false;
                any_missed = true;
            }
        }
        key_results.push(KeyResultDetail {
            id: kr_id.to_string(),
            goal_id: goal_id.to_string(),
            title: kr_title,
            owner_id: kr_owner,
            outcome_status: st,
            version: kr_ver,
        });
    }
    let outcome_status = if key_results.is_empty() {
        "pending"
    } else if all_met {
        "met"
    } else if period_ended && any_missed {
        "missed"
    } else if any_pending {
        "pending"
    } else {
        "missed"
    };
    let prod_sql = format!(
        "SELECT gp.product_id::text FROM goal_products gp \
         JOIN products p ON p.org_id=gp.org_id AND p.id=gp.product_id \
         WHERE gp.org_id=$1 AND gp.goal_id=$5 AND {} ORDER BY gp.product_id",
        access::PRODUCT_READ
    );
    let product_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(prod_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(goal_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let proj_sql = format!(
        "SELECT gp.project_id::text FROM goal_projects gp \
         JOIN task_projects p ON p.org_id=gp.org_id AND p.id=gp.project_id \
         WHERE gp.org_id=$1 AND gp.goal_id=$5 AND {} ORDER BY gp.project_id",
        access::PROJECT_READ
    );
    let project_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(proj_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(goal_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    Ok(GoalDetail {
        id: goal_id.to_string(),
        title: row.0,
        description: row.1,
        period_label: row.2,
        starts_on: row.3,
        ends_on: row.4,
        owner_id: row.5,
        status: row.6,
        outcome_status: outcome_status.to_owned(),
        key_results,
        product_ids,
        project_ids,
        version: row.8,
        created_at: row.9,
        updated_at: row.10,
    })
}

pub async fn list_goals(
    pool: &PgPool,
    caller: &Caller,
    page: PageQuery,
) -> Result<Page<GoalDetail>> {
    let (mut cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    if caller.is_guest() {
        return Ok(Page::new(Vec::new(), limit, |g| g.id.clone()));
    }
    let page_limit = usize::try_from(limit).unwrap_or_default();
    let batch = (limit + 1) * 4;
    let mut out = Vec::new();
    loop {
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM goals WHERE org_id=$1 AND id>$2 ORDER BY id LIMIT $3",
        )
        .bind(caller.org_id)
        .bind(cursor)
        .bind(batch)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        let fetched = ids.len();
        let Some(last_id) = ids.last().copied() else {
            break;
        };
        for gid in ids {
            if can_read_goal(&mut tx, caller, gid).await? {
                out.push(hydrate_goal(&mut tx, caller, gid).await?);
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
    Ok(Page::new(out, limit, |g| g.id.clone()))
}

pub async fn get_goal(pool: &PgPool, caller: &Caller, goal_id: Uuid) -> Result<GoalDetail> {
    let mut tx = begin(pool, caller, false).await?;
    if !can_read_goal(&mut tx, caller, goal_id).await? {
        return Err(missing());
    }
    hydrate_goal(&mut tx, caller, goal_id).await
}

pub async fn create_goal(
    pool: &PgPool,
    caller: &Caller,
    key: &str,
    input: NewGoal,
) -> Result<GoalDetail> {
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    let receipt = Receipt::new(caller, "/goals", key, &input)?;
    if let Some(saved) = receipt.replay::<GoalDetail>(&mut tx).await? {
        if !can_read_goal(&mut tx, caller, parse_id(&saved.id, "id")?).await? {
            return Err(missing());
        }
        return Ok(saved);
    }
    let title = non_empty_trimmed(&input.title, 200, "/title")?;
    check_len(&input.description, 4000, "/description")?;
    let period_label = non_empty_trimmed(&input.period_label, 60, "/periodLabel")?;
    let starts_on = parse_date_req(&input.starts_on, "/startsOn")?;
    let ends_on = parse_date_req(&input.ends_on, "/endsOn")?;
    if starts_on > ends_on {
        return Err(invalid("/endsOn"));
    }
    if !matches!(input.status.as_str(), "draft" | "active") {
        return Err(invalid("/status"));
    }
    if input.status == "active" && input.key_results.is_empty() {
        return Err(conflict());
    }
    let owner_id = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => caller.user_id,
    };
    let product_ids = parse_unique_ids(&input.product_ids, "/productIds", 50)?;
    let project_ids = parse_unique_ids(&input.project_ids, "/projectIds", 50)?;
    for &pid in &product_ids {
        access::product(&mut tx, caller, pid, false).await?;
    }
    for &pid in &project_ids {
        access::project(&mut tx, caller, pid, false).await?;
    }
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO goals(id, org_id, title, description, period_label, starts_on, ends_on, owner_id, status)
         VALUES($1,$2,$3,$4,$5,$6::text::date,$7::text::date,$8,$9)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(title)
    .bind(input.description.trim())
    .bind(period_label)
    .bind(starts_on)
    .bind(ends_on)
    .bind(owner_id)
    .bind(&input.status)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    for kr in &input.key_results {
        let kr_title = non_empty_trimmed(&kr.title, 200, "/keyResults/title")?;
        let kr_owner = match kr.owner_id.as_deref() {
            Some(raw) => {
                let uid = parse_id(raw, "/keyResults/ownerId")?;
                require_active_internal(&mut tx, caller.org_id, uid, "/keyResults/ownerId").await?;
                uid
            }
            None => owner_id,
        };
        sqlx::query(
            "INSERT INTO key_results(id, org_id, goal_id, title, owner_id) VALUES($1,$2,$3,$4,$5)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(kr_title)
        .bind(kr_owner)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    for pid in product_ids {
        sqlx::query(
            "INSERT INTO goal_products(id, org_id, goal_id, product_id) VALUES($1,$2,$3,$4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    for pid in project_ids {
        sqlx::query(
            "INSERT INTO goal_projects(id, org_id, goal_id, project_id) VALUES($1,$2,$3,$4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    let result = hydrate_goal(&mut tx, caller, id).await?;
    caller
        .audit(
            &mut tx,
            "work.goal_created",
            "goal",
            id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub(crate) struct EditableGoal {
    pub owner_id: Uuid,
    pub title: String,
    pub description: String,
    pub status: String,
    pub version: i64,
}

/// Checks read access (404), edit authority (403: goal owner or org admin, never guest),
/// and open state (409 when closed), locking the goal row `FOR UPDATE`.
pub(crate) async fn require_goal_edit(
    conn: &mut PgConnection,
    caller: &Caller,
    goal_id: Uuid,
) -> Result<EditableGoal> {
    if !can_read_goal(conn, caller, goal_id).await? {
        return Err(missing());
    }
    let (owner_id, title, description, status, version): (Uuid, String, String, String, i64) =
        sqlx::query_as(
            "SELECT owner_id, title, description, status, version FROM goals WHERE org_id=$1 AND id=$2 FOR UPDATE",
        )
        .bind(caller.org_id)
        .bind(goal_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    if caller.is_guest() || (owner_id != caller.user_id && !caller.is_org_admin()) {
        return Err(denied());
    }
    if status == "closed" {
        return Err(conflict());
    }
    Ok(EditableGoal {
        owner_id,
        title,
        description,
        status,
        version,
    })
}

pub async fn update_goal(
    pool: &PgPool,
    caller: &Caller,
    goal_id: Uuid,
    input: UpdateGoal,
) -> Result<GoalDetail> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let EditableGoal {
        owner_id,
        title: cur_title,
        description: cur_desc,
        status: cur_status,
        version: cur_ver,
    } = require_goal_edit(&mut tx, caller, goal_id).await?;
    if cur_ver != input.expected_version {
        return Err(conflict());
    }
    if let Some(ref new_krs) = input.add_key_results {
        for kr in new_krs {
            let kr_title = non_empty_trimmed(&kr.title, 200, "/addKeyResults/title")?;
            let kr_owner = match kr.owner_id.as_deref() {
                Some(raw) => {
                    let uid = parse_id(raw, "/addKeyResults/ownerId")?;
                    require_active_internal(&mut tx, caller.org_id, uid, "/addKeyResults/ownerId")
                        .await?;
                    uid
                }
                None => owner_id,
            };
            sqlx::query(
                "INSERT INTO key_results(id, org_id, goal_id, title, owner_id) VALUES($1,$2,$3,$4,$5)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(goal_id)
            .bind(kr_title)
            .bind(kr_owner)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
    }
    let next_status = match input.status.as_deref() {
        Some(st @ ("draft" | "active" | "closed")) => {
            if st == "active" {
                let kr_count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM key_results WHERE org_id=$1 AND goal_id=$2",
                )
                .bind(caller.org_id)
                .bind(goal_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
                if kr_count == 0 {
                    return Err(conflict());
                }
            }
            st.to_owned()
        }
        Some(_) => return Err(invalid("/status")),
        None => cur_status,
    };
    let next_title = match input.title.as_deref() {
        Some(raw) => non_empty_trimmed(raw, 200, "/title")?,
        None => cur_title,
    };
    let next_desc = match input.description {
        Some(raw) => {
            check_len(&raw, 4000, "/description")?;
            raw.trim().to_owned()
        }
        None => cur_desc,
    };
    sqlx::query(
        "UPDATE goals SET title=$3, description=$4, status=$5, version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(goal_id)
    .bind(next_title)
    .bind(next_desc)
    .bind(next_status)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let result = hydrate_goal(&mut tx, caller, goal_id).await?;
    caller
        .audit(
            &mut tx,
            "work.goal_updated",
            "goal",
            goal_id,
            serde_json::json!({}),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

async fn hydrate_initiative(
    conn: &mut PgConnection,
    caller: &Caller,
    init_id: Uuid,
) -> Result<InitiativeDetail> {
    let row: (String, String, String, String, i64, String, String) = sqlx::query_as(
        "SELECT title, description, owner_id::text, status, version, \
                to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM initiatives WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(init_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    let raw_goals: Vec<Uuid> = sqlx::query_scalar(
        "SELECT goal_id FROM initiative_goals WHERE org_id=$1 AND initiative_id=$2 ORDER BY goal_id",
    )
    .bind(caller.org_id)
    .bind(init_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let mut goal_ids = Vec::new();
    for gid in raw_goals {
        if can_read_goal(&mut *conn, caller, gid).await? {
            goal_ids.push(gid.to_string());
        }
    }
    let prod_sql = format!(
        "SELECT ip.product_id::text FROM initiative_products ip \
         JOIN products p ON p.org_id=ip.org_id AND p.id=ip.product_id \
         WHERE ip.org_id=$1 AND ip.initiative_id=$5 AND {} ORDER BY ip.product_id",
        access::PRODUCT_READ
    );
    let product_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(prod_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(init_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let proj_sql = format!(
        "SELECT ip.project_id::text FROM initiative_projects ip \
         JOIN task_projects p ON p.org_id=ip.org_id AND p.id=ip.project_id \
         WHERE ip.org_id=$1 AND ip.initiative_id=$5 AND {} ORDER BY ip.project_id",
        access::PROJECT_READ
    );
    let project_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(proj_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(init_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    Ok(InitiativeDetail {
        id: init_id.to_string(),
        title: row.0,
        description: row.1,
        owner_id: row.2,
        status: row.3,
        goal_ids,
        product_ids,
        project_ids,
        version: row.4,
        created_at: row.5,
        updated_at: row.6,
    })
}

pub async fn list_initiatives(
    pool: &PgPool,
    caller: &Caller,
    page: PageQuery,
) -> Result<Page<InitiativeDetail>> {
    let (mut cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    if caller.is_guest() {
        return Ok(Page::new(Vec::new(), limit, |i| i.id.clone()));
    }
    let page_limit = usize::try_from(limit).unwrap_or_default();
    let batch = (limit + 1) * 4;
    let mut out = Vec::new();
    loop {
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM initiatives WHERE org_id=$1 AND id>$2 ORDER BY id LIMIT $3",
        )
        .bind(caller.org_id)
        .bind(cursor)
        .bind(batch)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        let fetched = ids.len();
        let Some(last_id) = ids.last().copied() else {
            break;
        };
        for id in ids {
            if can_read_initiative(&mut tx, caller, id).await? {
                out.push(hydrate_initiative(&mut tx, caller, id).await?);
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
    Ok(Page::new(out, limit, |i| i.id.clone()))
}

pub async fn get_initiative(
    pool: &PgPool,
    caller: &Caller,
    init_id: Uuid,
) -> Result<InitiativeDetail> {
    let mut tx = begin(pool, caller, false).await?;
    if caller.is_guest() || !can_read_initiative(&mut tx, caller, init_id).await? {
        return Err(missing());
    }
    hydrate_initiative(&mut tx, caller, init_id).await
}

pub async fn create_initiative(
    pool: &PgPool,
    caller: &Caller,
    key: &str,
    input: NewInitiative,
) -> Result<InitiativeDetail> {
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    let receipt = Receipt::new(caller, "/initiatives", key, &input)?;
    if let Some(saved) = receipt.replay::<InitiativeDetail>(&mut tx).await? {
        let saved_id = parse_id(&saved.id, "id")?;
        if !can_read_initiative(&mut tx, caller, saved_id).await? {
            return Err(missing());
        }
        return hydrate_initiative(&mut tx, caller, saved_id).await;
    }
    let title = non_empty_trimmed(&input.title, 200, "/title")?;
    check_len(&input.description, 4000, "/description")?;
    if !matches!(
        input.status.as_str(),
        "planned" | "active" | "completed" | "archived"
    ) {
        return Err(invalid("/status"));
    }
    let owner_id = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => caller.user_id,
    };
    let goal_ids = parse_unique_ids(&input.goal_ids, "/goalIds", 50)?;
    let product_ids = parse_unique_ids(&input.product_ids, "/productIds", 50)?;
    let project_ids = parse_unique_ids(&input.project_ids, "/projectIds", 50)?;
    for &gid in &goal_ids {
        if !can_read_goal(&mut tx, caller, gid).await? {
            return Err(missing());
        }
    }
    for &pid in &product_ids {
        access::product(&mut tx, caller, pid, false).await?;
    }
    for &pid in &project_ids {
        access::project(&mut tx, caller, pid, false).await?;
    }
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO initiatives(id, org_id, title, description, owner_id, status)
         VALUES($1,$2,$3,$4,$5,$6)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(title)
    .bind(input.description.trim())
    .bind(owner_id)
    .bind(&input.status)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    for gid in goal_ids {
        sqlx::query(
            "INSERT INTO initiative_goals(id, org_id, initiative_id, goal_id) VALUES($1,$2,$3,$4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(gid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    for pid in product_ids {
        sqlx::query(
            "INSERT INTO initiative_products(id, org_id, initiative_id, product_id) VALUES($1,$2,$3,$4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    for pid in project_ids {
        sqlx::query(
            "INSERT INTO initiative_projects(id, org_id, initiative_id, project_id) VALUES($1,$2,$3,$4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    let result = hydrate_initiative(&mut tx, caller, id).await?;
    caller
        .audit(
            &mut tx,
            "work.initiative_created",
            "initiative",
            id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
