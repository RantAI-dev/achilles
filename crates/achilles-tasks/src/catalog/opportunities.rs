//! Product discovery opportunities, evidence signals, and required delivery attribution.
pub use super::opportunity_evidence::{
    NewOpportunityEvidence, OpportunityEvidence, add_evidence, list_evidence,
};
use super::{
    ITEM_CONTRIBUTES_TO_PRODUCT_SQL, check_len, item_contributes_to_product, non_empty_trimmed,
    parse_unique_ids, require_active_internal, require_product_contribute,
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
pub struct ListOpportunitiesQuery {
    pub stage: Option<String>,
    pub horizon: Option<String>,
    pub feature_id: Option<String>,
    pub include_archived: Option<bool>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewOpportunity {
    pub problem: String,
    #[serde(default)]
    pub evidence_context: String,
    #[serde(default)]
    pub source_summary: String,
    pub owner_id: Option<String>,
    #[serde(default = "default_priority")]
    pub priority: String,
    #[serde(default = "default_horizon")]
    pub horizon: String,
    #[serde(default)]
    pub rank: i32,
    #[serde(default)]
    pub feature_ids: Vec<String>,
    #[serde(default)]
    pub project_ids: Vec<String>,
    #[serde(default)]
    pub required_item_ids: Vec<String>,
    pub source_release_id: Option<String>,
    #[serde(default)]
    pub ensure_direct_product_links: bool,
}

fn default_priority() -> String {
    "medium".to_owned()
}
fn default_horizon() -> String {
    "next".to_owned()
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateOpportunity {
    pub expected_version: i64,
    pub problem: Option<String>,
    pub evidence_context: Option<String>,
    pub source_summary: Option<String>,
    pub owner_id: Option<String>,
    pub priority: Option<String>,
    pub horizon: Option<String>,
    pub stage: Option<String>,
    pub stage_reason: Option<String>,
    pub rank: Option<i32>,
    pub feature_ids: Option<Vec<String>>,
    pub project_ids: Option<Vec<String>>,
    pub required_item_ids: Option<Vec<String>>,
    #[serde(default)]
    pub ensure_direct_product_links: bool,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Opportunity {
    pub id: String,
    pub product_id: String,
    pub owner_id: String,
    pub problem: String,
    pub evidence_context: String,
    pub source_summary: String,
    pub priority: String,
    pub horizon: String,
    pub stage: String,
    pub stage_reason: String,
    pub rank: i32,
    pub resolved_release_id: Option<String>,
    pub source_release_id: Option<String>,
    pub evidence_count: i64,
    pub feature_ids: Vec<String>,
    pub project_ids: Vec<String>,
    pub required_item_ids: Vec<String>,
    pub contributing_release_ids: Vec<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(sqlx::FromRow)]
struct OpportunityRow {
    id: Uuid,
    product_id: Uuid,
    owner_id: String,
    problem: String,
    evidence_context: String,
    source_summary: String,
    priority: String,
    horizon: String,
    stage: String,
    stage_reason: String,
    rank: i32,
    resolved_release_id: Option<String>,
    source_release_id: Option<String>,
    evidence_count: i64,
    version: i64,
    created_at: String,
    updated_at: String,
}

const OPP_SELECT: &str = "o.id, o.product_id, o.owner_id::text, o.problem, o.evidence_context, \
    o.source_summary, o.priority, o.horizon, o.stage, o.stage_reason, o.rank, \
    o.resolved_release_id::text, o.source_release_id::text, \
    (SELECT COUNT(*) FROM opportunity_evidence e WHERE e.org_id=o.org_id AND e.opportunity_id=o.id) AS evidence_count, \
    o.version, \
    to_char(o.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
    to_char(o.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

async fn compute_effective_stage(
    conn: &mut PgConnection,
    org_id: Uuid,
    product_id: Uuid,
    opp_id: Uuid,
    stored_stage: &str,
) -> Result<String> {
    if !matches!(stored_stage, "in_delivery" | "needs_relink") {
        return Ok(stored_stage.to_owned());
    }
    let sql = format!(
        "SELECT EXISTS(
            SELECT 1 FROM opportunity_required_items ori
            JOIN tasks w ON w.org_id=ori.org_id AND w.id=ori.item_id
            WHERE ori.org_id=$1 AND ori.opportunity_id=$3
              AND NOT ({ITEM_CONTRIBUTES_TO_PRODUCT_SQL})
              AND NOT EXISTS(
                  SELECT 1 FROM release_snapshot_items rsi
                  JOIN release_snapshots rs ON rs.org_id=rsi.org_id AND rs.release_id=rsi.release_id
                  WHERE rsi.org_id=$1 AND rs.product_id=$2 AND rsi.item_id=w.id
              )
        )"
    );
    let lost_attribution: bool = sqlx::query_scalar(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(product_id)
        .bind(opp_id)
        .fetch_one(conn)
        .await
        .map_err(db)?;
    if lost_attribution {
        Ok("needs_relink".to_owned())
    } else {
        Ok("in_delivery".to_owned())
    }
}

async fn hydrate_opportunity(
    conn: &mut PgConnection,
    caller: &Caller,
    row: OpportunityRow,
) -> Result<Opportunity> {
    let stage = compute_effective_stage(
        &mut *conn,
        caller.org_id,
        row.product_id,
        row.id,
        &row.stage,
    )
    .await?;
    let feature_ids: Vec<String> = sqlx::query_scalar(
        "SELECT feature_id::text FROM opportunity_features WHERE org_id=$1 AND opportunity_id=$2 ORDER BY feature_id",
    )
    .bind(caller.org_id)
    .bind(row.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let proj_sql = format!(
        "SELECT op.project_id::text FROM opportunity_projects op
         JOIN task_projects p ON p.org_id=op.org_id AND p.id=op.project_id
         WHERE op.org_id=$1 AND op.opportunity_id=$5 AND {} ORDER BY op.project_id",
        access::PROJECT_READ
    );
    let project_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(proj_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(row.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let item_sql = format!(
        "SELECT ori.item_id::text FROM opportunity_required_items ori
         JOIN tasks w ON w.org_id=ori.org_id AND w.id=ori.item_id
         WHERE ori.org_id=$1 AND ori.opportunity_id=$5 AND {} ORDER BY ori.item_id",
        access::item_read()
    );
    let required_item_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(item_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(row.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let contributing_release_ids: Vec<String> = sqlx::query_scalar(
        "SELECT release_id::text FROM release_snapshot_opportunities
         WHERE org_id=$1 AND opportunity_id=$2 ORDER BY release_id",
    )
    .bind(caller.org_id)
    .bind(row.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    Ok(Opportunity {
        id: row.id.to_string(),
        product_id: row.product_id.to_string(),
        owner_id: row.owner_id,
        problem: row.problem,
        evidence_context: row.evidence_context,
        source_summary: row.source_summary,
        priority: row.priority,
        horizon: row.horizon,
        stage,
        stage_reason: row.stage_reason,
        rank: row.rank,
        resolved_release_id: row.resolved_release_id,
        source_release_id: row.source_release_id,
        evidence_count: row.evidence_count,
        feature_ids,
        project_ids,
        required_item_ids,
        contributing_release_ids,
        version: row.version,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

async fn validate_and_link_features(
    conn: &mut PgConnection,
    org_id: Uuid,
    product_id: Uuid,
    opp_id: Uuid,
    feature_ids: &[Uuid],
) -> Result<()> {
    for &fid in feature_ids {
        let row: Option<(Uuid, String)> =
            sqlx::query_as("SELECT product_id, stage FROM features WHERE org_id=$1 AND id=$2")
                .bind(org_id)
                .bind(fid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?;
        let (f_prod, stage) = row.ok_or_else(missing)?;
        if f_prod != product_id || stage == "retired" {
            return Err(conflict());
        }
        sqlx::query(
            "INSERT INTO opportunity_features(id, org_id, product_id, opportunity_id, feature_id)
             VALUES($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org_id)
        .bind(product_id)
        .bind(opp_id)
        .bind(fid)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }
    Ok(())
}

async fn validate_and_link_projects(
    conn: &mut PgConnection,
    caller: &Caller,
    opp_id: Uuid,
    project_ids: &[Uuid],
) -> Result<()> {
    for &pid in project_ids {
        access::project(&mut *conn, caller, pid, false).await?;
        sqlx::query(
            "INSERT INTO opportunity_projects(id, org_id, opportunity_id, project_id)
             VALUES($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(opp_id)
        .bind(pid)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }
    Ok(())
}

async fn validate_and_link_required_items(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
    opp_id: Uuid,
    item_ids: &[Uuid],
    ensure_direct: bool,
) -> Result<()> {
    for &item_id in item_ids {
        access::item(&mut *conn, caller, item_id, false).await?;
        let (type_key, proj_state): (String, String) = sqlx::query_as(
            "SELECT w.type_key, COALESCE(p.state, 'active')
             FROM tasks w
             LEFT JOIN task_projects p ON p.org_id=w.org_id AND p.id=w.project_id
             WHERE w.org_id=$1 AND w.id=$2",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
        if type_key == "epic" || proj_state == "archived" {
            return Err(conflict());
        }
        let contributes =
            item_contributes_to_product(&mut *conn, caller.org_id, product_id, item_id).await?;
        if !contributes {
            if ensure_direct {
                access::item(&mut *conn, caller, item_id, true).await?;
                sqlx::query(
                    "INSERT INTO work_products(id, org_id, item_id, product_id)
                     VALUES($1, $2, $3, $4) ON CONFLICT (org_id, item_id, product_id) DO NOTHING",
                )
                .bind(Uuid::now_v7())
                .bind(caller.org_id)
                .bind(item_id)
                .bind(product_id)
                .execute(&mut *conn)
                .await
                .map_err(db)?;
            } else {
                return Err(conflict());
            }
        }
        sqlx::query(
            "INSERT INTO opportunity_required_items(id, org_id, opportunity_id, item_id)
             VALUES($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(opp_id)
        .bind(item_id)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }
    Ok(())
}

pub async fn list_opportunities(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    query: ListOpportunitiesQuery,
) -> Result<Page<Opportunity>> {
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (mut cursor, limit) = page.bounds()?;
    if let Some(ref st) = query.stage
        && !matches!(
            st.as_str(),
            "discovery" | "in_delivery" | "needs_relink" | "released" | "deferred" | "archived"
        )
    {
        return Err(invalid("stage"));
    }
    if let Some(ref hz) = query.horizon
        && !matches!(hz.as_str(), "now" | "next" | "later")
    {
        return Err(invalid("horizon"));
    }
    let feature_id = query
        .feature_id
        .as_deref()
        .map(|s| parse_id(s, "featureId"))
        .transpose()?;
    let include_archived =
        query.include_archived.unwrap_or(false) || query.stage.as_deref() == Some("archived");
    let mut tx = begin(pool, caller, false).await?;
    access::product(&mut tx, caller, product_id, false).await?;
    let sql = format!(
        "SELECT {OPP_SELECT} FROM opportunities o
         WHERE o.org_id=$1 AND o.product_id=$2
           AND ($3::text IS NULL OR o.horizon=$3)
           AND ($4 OR o.stage <> 'archived')
           AND ($5::uuid IS NULL OR EXISTS(
               SELECT 1 FROM opportunity_features f
               WHERE f.org_id=o.org_id AND f.opportunity_id=o.id AND f.feature_id=$5
           ))
           AND ($6::text IS NULL OR o.stage=$6 OR ($6 IN ('in_delivery','needs_relink') AND o.stage IN ('in_delivery','needs_relink')))
           AND o.id>$7
         ORDER BY o.id LIMIT $8"
    );
    let page_limit = usize::try_from(limit).unwrap_or_default();
    let batch = (limit + 1) * 4;
    let mut out = Vec::new();
    loop {
        let rows: Vec<OpportunityRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(product_id)
            .bind(&query.horizon)
            .bind(include_archived)
            .bind(feature_id)
            .bind(query.stage.as_deref())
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
            let hydrated = hydrate_opportunity(&mut tx, caller, row).await?;
            if let Some(ref want_stage) = query.stage
                && &hydrated.stage != want_stage
            {
                continue;
            }
            out.push(hydrated);
            if out.len() > page_limit {
                break;
            }
        }
        if out.len() > page_limit || i64::try_from(fetched).unwrap_or(i64::MAX) < batch {
            break;
        }
        cursor = last_id;
    }
    Ok(Page::new(out, limit, |o| o.id.clone()))
}

pub async fn get_opportunity(
    pool: &PgPool,
    caller: &Caller,
    opportunity_id: Uuid,
) -> Result<Opportunity> {
    let mut tx = begin(pool, caller, false).await?;
    let sql = format!(
        "SELECT {OPP_SELECT} FROM opportunities o
         JOIN products p ON p.org_id=o.org_id AND p.id=o.product_id
         WHERE o.org_id=$1 AND o.id=$5 AND {}",
        access::PRODUCT_READ
    );
    let row: OpportunityRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(opportunity_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    hydrate_opportunity(&mut tx, caller, row).await
}

pub async fn create_opportunity(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    key: &str,
    input: NewOpportunity,
) -> Result<Opportunity> {
    let mut tx = begin(pool, caller, true).await?;
    require_product_contribute(&mut tx, caller, product_id).await?;
    let route = format!("/products/{product_id}/opportunities");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<Opportunity>(&mut tx).await? {
        return Ok(saved);
    }
    let result = create_opportunity_in_tx(&mut tx, caller, product_id, input).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Creates a Discovery opportunity inside an existing org write transaction.
pub(crate) async fn create_opportunity_in_tx(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
    input: NewOpportunity,
) -> Result<Opportunity> {
    require_product_contribute(&mut *conn, caller, product_id).await?;
    let problem = non_empty_trimmed(&input.problem, 2000, "/problem")?;
    check_len(&input.evidence_context, 4000, "/evidenceContext")?;
    check_len(&input.source_summary, 500, "/sourceSummary")?;
    if !matches!(
        input.priority.as_str(),
        "low" | "medium" | "high" | "urgent"
    ) {
        return Err(invalid("/priority"));
    }
    if !matches!(input.horizon.as_str(), "now" | "next" | "later") {
        return Err(invalid("/horizon"));
    }
    let owner_id = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut *conn, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => caller.user_id,
    };
    let source_release_id = input
        .source_release_id
        .as_deref()
        .map(|s| parse_id(s, "/sourceReleaseId"))
        .transpose()?;
    if let Some(srid) = source_release_id {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM product_releases WHERE org_id=$1 AND product_id=$2 AND id=$3)",
        )
        .bind(caller.org_id)
        .bind(product_id)
        .bind(srid)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
        if !exists {
            return Err(missing());
        }
    }
    let feature_ids = parse_unique_ids(&input.feature_ids, "/featureIds", 100)?;
    let project_ids = parse_unique_ids(&input.project_ids, "/projectIds", 100)?;
    let item_ids = parse_unique_ids(&input.required_item_ids, "/requiredItemIds", 200)?;
    let initial_stage = if item_ids.is_empty() {
        "discovery"
    } else {
        "in_delivery"
    };
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO opportunities(
            id, org_id, product_id, owner_id, problem, evidence_context, source_summary,
            priority, horizon, stage, rank, source_release_id
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(product_id)
    .bind(owner_id)
    .bind(problem)
    .bind(input.evidence_context.trim())
    .bind(input.source_summary.trim())
    .bind(&input.priority)
    .bind(&input.horizon)
    .bind(initial_stage)
    .bind(input.rank)
    .bind(source_release_id)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    validate_and_link_features(&mut *conn, caller.org_id, product_id, id, &feature_ids).await?;
    validate_and_link_projects(&mut *conn, caller, id, &project_ids).await?;
    validate_and_link_required_items(
        &mut *conn,
        caller,
        product_id,
        id,
        &item_ids,
        input.ensure_direct_product_links,
    )
    .await?;
    let row_sql = format!("SELECT {OPP_SELECT} FROM opportunities o WHERE o.org_id=$1 AND o.id=$2");
    let row: OpportunityRow = sqlx::query_as(AssertSqlSafe(row_sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
    let result = hydrate_opportunity(&mut *conn, caller, row).await?;
    caller
        .audit(
            &mut *conn,
            "work.opportunity_created",
            "opportunity",
            id,
            serde_json::json!({ "productId": product_id.to_string() }),
        )
        .await?;
    Ok(result)
}

pub async fn update_opportunity(
    pool: &PgPool,
    caller: &Caller,
    opportunity_id: Uuid,
    input: UpdateOpportunity,
) -> Result<Opportunity> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    #[derive(sqlx::FromRow)]
    struct LockedOpportunity {
        product_id: Uuid,
        owner_id: Uuid,
        stage: String,
        version: i64,
        is_mgr: bool,
        is_archived: bool,
        problem: String,
        evidence_context: String,
        source_summary: String,
        priority: String,
        horizon: String,
        stage_reason: String,
        rank: i32,
    }
    let sql = format!(
        "SELECT o.product_id, o.owner_id, o.stage, o.version, (p.owner_id=$2 OR $3) AS is_mgr, p.is_archived,
                o.problem, o.evidence_context, o.source_summary, o.priority, o.horizon, o.stage_reason, o.rank
         FROM opportunities o
         JOIN products p ON p.org_id=o.org_id AND p.id=o.product_id
         WHERE o.org_id=$1 AND o.id=$5 AND {} FOR UPDATE OF o",
        access::PRODUCT_READ
    );
    let cur: LockedOpportunity = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(opportunity_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let LockedOpportunity {
        product_id,
        owner_id: cur_owner,
        stage: cur_stage,
        version: cur_ver,
        is_mgr,
        is_archived: prod_archived,
        problem: cur_prob,
        evidence_context: cur_ctx,
        source_summary: cur_src,
        priority: cur_prio,
        horizon: cur_hor,
        stage_reason: cur_reason,
        rank: cur_rank,
    } = cur;
    if caller.is_guest() || (!is_mgr && cur_owner != caller.user_id) {
        return Err(denied());
    }
    if prod_archived || cur_ver != input.expected_version {
        return Err(conflict());
    }
    if cur_stage == "released" && input.required_item_ids.is_some() {
        return Err(conflict());
    }
    let next_problem = match input.problem.as_deref() {
        Some(raw) => non_empty_trimmed(raw, 2000, "/problem")?,
        None => cur_prob,
    };
    let next_ctx = match input.evidence_context {
        Some(raw) => {
            check_len(&raw, 4000, "/evidenceContext")?;
            raw.trim().to_owned()
        }
        None => cur_ctx,
    };
    let next_src = match input.source_summary {
        Some(raw) => {
            check_len(&raw, 500, "/sourceSummary")?;
            raw.trim().to_owned()
        }
        None => cur_src,
    };
    let next_owner = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => cur_owner,
    };
    let next_priority = match input.priority {
        Some(p) => {
            if !matches!(p.as_str(), "low" | "medium" | "high" | "urgent") {
                return Err(invalid("/priority"));
            }
            p
        }
        None => cur_prio,
    };
    let next_horizon = match input.horizon {
        Some(h) => {
            if !matches!(h.as_str(), "now" | "next" | "later") {
                return Err(invalid("/horizon"));
            }
            h
        }
        None => cur_hor,
    };
    let next_reason = match input.stage_reason {
        Some(r) => {
            check_len(&r, 1000, "/stageReason")?;
            r.trim().to_owned()
        }
        None => cur_reason,
    };
    let next_rank = input.rank.unwrap_or(cur_rank);

    if let Some(ref raw_fids) = input.feature_ids {
        let fids = parse_unique_ids(raw_fids, "/featureIds", 100)?;
        sqlx::query("DELETE FROM opportunity_features WHERE org_id=$1 AND opportunity_id=$2")
            .bind(caller.org_id)
            .bind(opportunity_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        validate_and_link_features(&mut tx, caller.org_id, product_id, opportunity_id, &fids)
            .await?;
    }
    if let Some(ref raw_pids) = input.project_ids {
        let hidden_proj_sql = format!(
            "SELECT EXISTS(
                SELECT 1 FROM opportunity_projects op
                JOIN task_projects p ON p.org_id=op.org_id AND p.id=op.project_id
                WHERE op.org_id=$1 AND op.opportunity_id=$5 AND NOT ({})
            )",
            access::PROJECT_READ
        );
        let has_hidden_proj: bool = sqlx::query_scalar(AssertSqlSafe(hidden_proj_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(opportunity_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        if has_hidden_proj {
            return Err(conflict());
        }
        let pids = parse_unique_ids(raw_pids, "/projectIds", 100)?;
        sqlx::query("DELETE FROM opportunity_projects WHERE org_id=$1 AND opportunity_id=$2")
            .bind(caller.org_id)
            .bind(opportunity_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        validate_and_link_projects(&mut tx, caller, opportunity_id, &pids).await?;
    }
    let mut item_count_changed: Option<usize> = None;
    if let Some(ref raw_iids) = input.required_item_ids {
        let hidden_item_sql = format!(
            "SELECT EXISTS(
                SELECT 1 FROM opportunity_required_items ori
                JOIN tasks w ON w.org_id=ori.org_id AND w.id=ori.item_id
                WHERE ori.org_id=$1 AND ori.opportunity_id=$5 AND NOT ({})
            )",
            access::item_read()
        );
        let has_hidden_item: bool = sqlx::query_scalar(AssertSqlSafe(hidden_item_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(opportunity_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        if has_hidden_item {
            return Err(conflict());
        }
        let iids = parse_unique_ids(raw_iids, "/requiredItemIds", 200)?;
        sqlx::query("DELETE FROM opportunity_required_items WHERE org_id=$1 AND opportunity_id=$2")
            .bind(caller.org_id)
            .bind(opportunity_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        validate_and_link_required_items(
            &mut tx,
            caller,
            product_id,
            opportunity_id,
            &iids,
            input.ensure_direct_product_links,
        )
        .await?;
        item_count_changed = Some(iids.len());
    }

    let next_stage = match input.stage.as_deref() {
        Some("released") => return Err(conflict()),
        Some(st @ ("discovery" | "in_delivery" | "deferred" | "archived")) => {
            if cur_stage == "released" && st != "archived" {
                return Err(conflict());
            }
            if st == "in_delivery" {
                let count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM opportunity_required_items WHERE org_id=$1 AND opportunity_id=$2",
                )
                .bind(caller.org_id)
                .bind(opportunity_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
                if count == 0 {
                    return Err(conflict());
                }
            }
            st.to_owned()
        }
        Some(_) => return Err(invalid("/stage")),
        None => match item_count_changed {
            Some(0) if matches!(cur_stage.as_str(), "in_delivery" | "needs_relink") => {
                "discovery".to_owned()
            }
            Some(n) if n > 0 && matches!(cur_stage.as_str(), "discovery" | "needs_relink") => {
                "in_delivery".to_owned()
            }
            _ => cur_stage,
        },
    };

    sqlx::query(
        "UPDATE opportunities
         SET problem=$3, evidence_context=$4, source_summary=$5, owner_id=$6,
             priority=$7, horizon=$8, stage=$9, stage_reason=$10, rank=$11,
             version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(opportunity_id)
    .bind(next_problem)
    .bind(next_ctx)
    .bind(next_src)
    .bind(next_owner)
    .bind(next_priority)
    .bind(next_horizon)
    .bind(&next_stage)
    .bind(next_reason)
    .bind(next_rank)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let row_sql = format!("SELECT {OPP_SELECT} FROM opportunities o WHERE o.org_id=$1 AND o.id=$2");
    let row: OpportunityRow = sqlx::query_as(AssertSqlSafe(row_sql.as_str()))
        .bind(caller.org_id)
        .bind(opportunity_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = hydrate_opportunity(&mut tx, caller, row).await?;
    caller
        .audit(
            &mut tx,
            "work.opportunity_updated",
            "opportunity",
            opportunity_id,
            serde_json::json!({ "stage": result.stage }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
