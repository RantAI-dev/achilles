//! Two-level product features, lifecycle transitions, dependency DAG, specs and decisions.
use super::feature_refs::{DECISION_FIELDS, DOC_FIELDS};
pub use super::feature_refs::{
    FeatureDecision, FeatureDocument, NewFeatureDecision, NewFeatureDocument, add_decision,
    add_document, check_feature_document_add, list_decisions, list_document_batch,
};
use super::{
    areas::ensure_default_area, check_len, non_empty_trimmed, parse_date_opt, parse_unique_ids,
    require_active_internal,
};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id, receipt::Receipt,
};
use serde::{Deserialize, Deserializer, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize, Default, utoipa::IntoParams)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct ListFeaturesQuery {
    pub q: Option<String>,
    pub area_id: Option<String>,
    pub stage: Option<String>,
    pub include_retired: Option<bool>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewFeature {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub area_id: Option<String>,
    pub parent_id: Option<String>,
    pub owner_id: Option<String>,
    #[serde(default = "default_stage")]
    pub stage: String,
    #[serde(default)]
    pub dependency_ids: Vec<String>,
}

fn default_stage() -> String {
    "planned".to_owned()
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateFeature {
    pub expected_version: i64,
    pub name: Option<String>,
    pub description: Option<String>,
    pub owner_id: Option<String>,
    pub area_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>)]
    pub parent_id: Option<Option<String>>,
    pub stage: Option<String>,
    pub stage_reason: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>)]
    pub effective_on: Option<Option<String>>,
    pub migration_message: Option<String>,
    pub dependency_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FeatureSummary {
    pub id: String,
    pub product_id: String,
    pub area_id: String,
    pub parent_id: Option<String>,
    pub owner_id: String,
    pub name: String,
    pub description: String,
    pub stage: String,
    pub stage_reason: String,
    pub effective_on: Option<String>,
    pub migration_message: String,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FeatureDetail {
    pub id: String,
    pub product_id: String,
    pub area_id: String,
    pub parent_id: Option<String>,
    pub owner_id: String,
    pub name: String,
    pub description: String,
    pub stage: String,
    pub stage_reason: String,
    pub effective_on: Option<String>,
    pub migration_message: String,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub subfeature_ids: Vec<String>,
    pub dependency_ids: Vec<String>,
    pub used_by_ids: Vec<String>,
    pub linked_work_item_ids: Vec<String>,
    pub documents: Vec<FeatureDocument>,
    pub decisions: Vec<FeatureDecision>,
}

const FEATURE_FIELDS: &str = "f.id::text, f.product_id::text, f.area_id::text, f.parent_id::text, \
    f.owner_id::text, f.name, f.description, f.stage, f.stage_reason, \
    to_char(f.effective_on,'YYYY-MM-DD') AS effective_on, f.migration_message, f.version, \
    to_char(f.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
    to_char(f.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

pub(crate) struct FeatureAccess {
    pub product_id: Uuid,
    pub area_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub owner_id: Uuid,
    pub stage: String,
    pub version: i64,
    pub is_product_manager: bool,
    pub product_archived: bool,
}

pub(crate) async fn load_feature_access(
    conn: &mut PgConnection,
    caller: &Caller,
    feature_id: Uuid,
    for_update: bool,
) -> Result<FeatureAccess> {
    let lock = if for_update { " FOR UPDATE OF f" } else { "" };
    let sql = format!(
        "SELECT f.product_id, f.area_id, f.parent_id, f.owner_id, f.stage, f.version, \
                (p.owner_id=$2 OR $3) AS is_mgr, p.is_archived \
         FROM features f \
         JOIN products p ON p.org_id=f.org_id AND p.id=f.product_id \
         WHERE f.org_id=$1 AND f.id=$5 AND {}{lock}",
        access::PRODUCT_READ
    );
    let row: (Uuid, Uuid, Option<Uuid>, Uuid, String, i64, bool, bool) =
        sqlx::query_as(AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(feature_id)
            .fetch_optional(conn)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
    Ok(FeatureAccess {
        product_id: row.0,
        area_id: row.1,
        parent_id: row.2,
        owner_id: row.3,
        stage: row.4,
        version: row.5,
        is_product_manager: row.6,
        product_archived: row.7,
    })
}

pub(crate) fn require_feature_edit(caller: &Caller, fa: &FeatureAccess) -> Result<()> {
    if caller.is_guest() || (!fa.is_product_manager && fa.owner_id != caller.user_id) {
        return Err(denied());
    }
    if fa.product_archived {
        return Err(conflict());
    }
    Ok(())
}

async fn load_feature_detail(
    conn: &mut PgConnection,
    caller: &Caller,
    feature_id: Uuid,
) -> Result<FeatureDetail> {
    let sql = format!(
        "SELECT {FEATURE_FIELDS} FROM features f \
         JOIN products p ON p.org_id=f.org_id AND p.id=f.product_id \
         WHERE f.org_id=$1 AND f.id=$5 AND {}",
        access::PRODUCT_READ
    );
    let summary: FeatureSummary = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(feature_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let subfeature_ids: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM features WHERE org_id=$1 AND parent_id=$2 ORDER BY id",
    )
    .bind(caller.org_id)
    .bind(feature_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    let dep_sql = format!(
        "SELECT fd.target_feature_id::text FROM feature_dependencies fd \
         JOIN features tf ON tf.org_id=fd.org_id AND tf.id=fd.target_feature_id \
         JOIN products p ON p.org_id=tf.org_id AND p.id=tf.product_id \
         WHERE fd.org_id=$1 AND fd.source_feature_id=$5 AND {} ORDER BY fd.target_feature_id",
        access::PRODUCT_READ
    );
    let dependency_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(dep_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(feature_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let used_sql = format!(
        "SELECT fd.source_feature_id::text FROM feature_dependencies fd \
         JOIN features sf ON sf.org_id=fd.org_id AND sf.id=fd.source_feature_id \
         JOIN products p ON p.org_id=sf.org_id AND p.id=sf.product_id \
         WHERE fd.org_id=$1 AND fd.target_feature_id=$5 AND {} ORDER BY fd.source_feature_id",
        access::PRODUCT_READ
    );
    let used_by_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(used_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(feature_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let work_sql = format!(
        "SELECT wf.item_id::text FROM work_features wf \
         JOIN tasks w ON w.org_id=wf.org_id AND w.id=wf.item_id \
         WHERE wf.org_id=$1 AND wf.feature_id=$5 AND {} ORDER BY wf.item_id",
        access::item_read()
    );
    let linked_work_item_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(work_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(feature_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let doc_sql = format!(
        "SELECT {DOC_FIELDS} FROM feature_documents WHERE org_id=$1 AND feature_id=$2 ORDER BY id"
    );
    let documents: Vec<FeatureDocument> = sqlx::query_as(AssertSqlSafe(doc_sql.as_str()))
        .bind(caller.org_id)
        .bind(feature_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let dec_sql = format!(
        "SELECT {DECISION_FIELDS} FROM feature_decisions d WHERE d.org_id=$1 AND d.feature_id=$2 ORDER BY d.id"
    );
    let decisions: Vec<FeatureDecision> = sqlx::query_as(AssertSqlSafe(dec_sql.as_str()))
        .bind(caller.org_id)
        .bind(feature_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    Ok(FeatureDetail {
        id: summary.id,
        product_id: summary.product_id,
        area_id: summary.area_id,
        parent_id: summary.parent_id,
        owner_id: summary.owner_id,
        name: summary.name,
        description: summary.description,
        stage: summary.stage,
        stage_reason: summary.stage_reason,
        effective_on: summary.effective_on,
        migration_message: summary.migration_message,
        version: summary.version,
        created_at: summary.created_at,
        updated_at: summary.updated_at,
        subfeature_ids,
        dependency_ids,
        used_by_ids,
        linked_work_item_ids,
        documents,
        decisions,
    })
}

async fn validate_dependencies(
    conn: &mut PgConnection,
    caller: &Caller,
    source_id: Uuid,
    targets: &[Uuid],
    replacing: bool,
) -> Result<()> {
    if replacing {
        let hidden_sql = format!(
            "SELECT EXISTS(
                SELECT 1 FROM feature_dependencies fd
                JOIN features tf ON tf.org_id=fd.org_id AND tf.id=fd.target_feature_id
                JOIN products p ON p.org_id=tf.org_id AND p.id=tf.product_id
                WHERE fd.org_id=$1 AND fd.source_feature_id=$5 AND NOT ({})
            )",
            access::PRODUCT_READ
        );
        let has_hidden: bool = sqlx::query_scalar(AssertSqlSafe(hidden_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(source_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db)?;
        if has_hidden {
            return Err(conflict());
        }
    }
    for &target_id in targets {
        if target_id == source_id {
            return Err(conflict());
        }
        let target_sql = format!(
            "SELECT f.stage FROM features f \
             JOIN products p ON p.org_id=f.org_id AND p.id=f.product_id \
             WHERE f.org_id=$1 AND f.id=$5 AND {}",
            access::PRODUCT_READ
        );
        let stage: String = sqlx::query_scalar(AssertSqlSafe(target_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(target_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        if stage == "retired" {
            return Err(conflict());
        }
        // Reject any transitive cycle: source -> target -> ... -> source.
        let reaches_source: bool = sqlx::query_scalar(
            "WITH RECURSIVE walk(id) AS (
                SELECT target_feature_id FROM feature_dependencies
                WHERE org_id=$1 AND source_feature_id=$2
                UNION
                SELECT fd.target_feature_id FROM feature_dependencies fd
                JOIN walk w ON w.id=fd.source_feature_id
                WHERE fd.org_id=$1
            )
            SELECT EXISTS(SELECT 1 FROM walk WHERE id=$3)",
        )
        .bind(caller.org_id)
        .bind(target_id)
        .bind(source_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
        if reaches_source {
            return Err(conflict());
        }
    }
    Ok(())
}

async fn validate_retirement(
    conn: &mut PgConnection,
    org_id: Uuid,
    feature_id: Uuid,
) -> Result<()> {
    let active_child: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM features WHERE org_id=$1 AND parent_id=$2 AND stage <> 'retired')",
    )
    .bind(org_id)
    .bind(feature_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if active_child {
        return Err(conflict());
    }
    let active_incoming_dep: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM feature_dependencies fd
            JOIN features sf ON sf.org_id=fd.org_id AND sf.id=fd.source_feature_id
            WHERE fd.org_id=$1 AND fd.target_feature_id=$2 AND sf.stage <> 'retired'
        )",
    )
    .bind(org_id)
    .bind(feature_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if active_incoming_dep {
        return Err(conflict());
    }
    let open_work: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM work_features wf
            JOIN tasks w ON w.org_id=wf.org_id AND w.id=wf.item_id
            WHERE wf.org_id=$1 AND wf.feature_id=$2 AND w.category NOT IN ('done','declined')
        )",
    )
    .bind(org_id)
    .bind(feature_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if open_work {
        return Err(conflict());
    }
    let planned_release: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM work_features wf
            JOIN release_items ri ON ri.org_id=wf.org_id AND ri.item_id=wf.item_id
            JOIN product_releases r ON r.org_id=ri.org_id AND r.id=ri.release_id
            WHERE wf.org_id=$1 AND wf.feature_id=$2 AND r.status='planned'
        )",
    )
    .bind(org_id)
    .bind(feature_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    if planned_release {
        return Err(conflict());
    }
    Ok(())
}

fn validate_stage_transition(
    from: &str,
    to: &str,
    reason: &str,
    effective_on: Option<&str>,
    is_product_manager: bool,
) -> Result<()> {
    if from == to {
        return Ok(());
    }
    match (from, to) {
        ("planned", "beta" | "live" | "retired") => Ok(()),
        ("beta", "live" | "deprecated") => Ok(()),
        ("beta", "planned") => {
            if reason.trim().is_empty() {
                return Err(invalid("/stageReason"));
            }
            Ok(())
        }
        ("live", "deprecated") => {
            if reason.trim().is_empty() {
                return Err(invalid("/stageReason"));
            }
            if effective_on.is_none() {
                return Err(invalid("/effectiveOn"));
            }
            Ok(())
        }
        ("deprecated", "live") => {
            if reason.trim().is_empty() {
                return Err(invalid("/stageReason"));
            }
            Ok(())
        }
        ("deprecated", "retired") => Ok(()),
        ("retired", "deprecated") => {
            if !is_product_manager {
                return Err(denied());
            }
            if reason.trim().is_empty() {
                return Err(invalid("/stageReason"));
            }
            Ok(())
        }
        _ => Err(conflict()),
    }
}

pub async fn list_features(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    query: ListFeaturesQuery,
) -> Result<Page<FeatureSummary>> {
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (cursor, limit) = page.bounds()?;
    let area_id = query
        .area_id
        .as_deref()
        .map(|s| parse_id(s, "areaId"))
        .transpose()?;
    if let Some(ref st) = query.stage
        && !matches!(
            st.as_str(),
            "planned" | "beta" | "live" | "deprecated" | "retired"
        )
    {
        return Err(invalid("stage"));
    }
    let include_retired =
        query.include_retired.unwrap_or(false) || query.stage.as_deref() == Some("retired");
    let q_like = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", s.to_lowercase()));
    let mut tx = begin(pool, caller, false).await?;
    access::product(&mut tx, caller, product_id, false).await?;
    let sql = format!(
        "SELECT {FEATURE_FIELDS} FROM features f
         WHERE f.org_id=$1 AND f.product_id=$2
           AND ($3::uuid IS NULL OR f.area_id=$3)
           AND ($4::text IS NULL OR f.stage=$4)
           AND ($5 OR f.stage <> 'retired')
           AND ($6::text IS NULL OR lower(f.name) LIKE $6 OR lower(f.description) LIKE $6)
           AND f.id>$7
         ORDER BY f.id LIMIT $8"
    );
    let rows: Vec<FeatureSummary> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(product_id)
        .bind(area_id)
        .bind(query.stage)
        .bind(include_retired)
        .bind(q_like)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(rows, limit, |f| f.id.clone()))
}

pub async fn get_feature(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
) -> Result<FeatureDetail> {
    let mut tx = begin(pool, caller, false).await?;
    load_feature_detail(&mut tx, caller, feature_id).await
}

pub async fn create_feature(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    key: &str,
    input: NewFeature,
) -> Result<FeatureDetail> {
    let mut tx = begin(pool, caller, true).await?;
    access::product(&mut tx, caller, product_id, true).await?;
    let route = format!("/products/{product_id}/features");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<FeatureDetail>(&mut tx).await? {
        return Ok(saved);
    }
    let name = non_empty_trimmed(&input.name, 120, "/name")?;
    check_len(&input.description, 4000, "/description")?;
    if !matches!(input.stage.as_str(), "planned" | "beta" | "live") {
        return Err(invalid("/stage"));
    }
    let product_owner: Uuid =
        sqlx::query_scalar("SELECT owner_id FROM products WHERE org_id=$1 AND id=$2")
            .bind(caller.org_id)
            .bind(product_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    let owner_id = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => product_owner,
    };
    let area_id = match input.area_id.as_deref() {
        Some(raw) => {
            let aid = parse_id(raw, "/areaId")?;
            let (area_product, archived): (Uuid, bool) = sqlx::query_as(
                "SELECT product_id, is_archived FROM product_areas WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(aid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
            if area_product != product_id || archived {
                return Err(conflict());
            }
            aid
        }
        None => ensure_default_area(&mut tx, caller.org_id, product_id).await?,
    };
    let parent_id = input
        .parent_id
        .as_deref()
        .map(|s| parse_id(s, "/parentId"))
        .transpose()?;
    if let Some(pid) = parent_id {
        let (p_prod, p_area, p_parent, p_stage): (Uuid, Uuid, Option<Uuid>, String) =
            sqlx::query_as(
                "SELECT product_id, area_id, parent_id, stage FROM features WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(pid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        if p_prod != product_id || p_area != area_id || p_parent.is_some() || p_stage == "retired" {
            return Err(conflict());
        }
    }
    let dep_ids = parse_unique_ids(&input.dependency_ids, "/dependencyIds", 100)?;
    let id = Uuid::now_v7();
    validate_dependencies(&mut tx, caller, id, &dep_ids, false).await?;
    sqlx::query(
        "INSERT INTO features(id, org_id, product_id, area_id, parent_id, owner_id, name, description, stage)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(product_id)
    .bind(area_id)
    .bind(parent_id)
    .bind(owner_id)
    .bind(name)
    .bind(input.description.trim())
    .bind(&input.stage)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    for dep in dep_ids {
        sqlx::query(
            "INSERT INTO feature_dependencies(id, org_id, source_feature_id, target_feature_id)
             VALUES($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(dep)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    let result = load_feature_detail(&mut tx, caller, id).await?;
    caller
        .audit(
            &mut tx,
            "work.feature_created",
            "feature",
            id,
            serde_json::json!({ "productId": product_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn update_feature(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
    input: UpdateFeature,
) -> Result<FeatureDetail> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let fa = load_feature_access(&mut tx, caller, feature_id, true).await?;
    require_feature_edit(caller, &fa)?;
    if fa.version != input.expected_version {
        return Err(conflict());
    }
    let (cur_name, cur_desc, cur_reason, cur_eff, cur_mig): (
        String,
        String,
        String,
        Option<String>,
        String,
    ) = sqlx::query_as(
        "SELECT name, description, stage_reason, to_char(effective_on,'YYYY-MM-DD'), migration_message
         FROM features WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(feature_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let next_name = match input.name.as_deref() {
        Some(raw) => non_empty_trimmed(raw, 120, "/name")?,
        None => cur_name,
    };
    let next_desc = match input.description {
        Some(raw) => {
            check_len(&raw, 4000, "/description")?;
            raw.trim().to_owned()
        }
        None => cur_desc,
    };
    let next_owner = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => fa.owner_id,
    };
    let next_area = match input.area_id.as_deref() {
        Some(raw) => {
            let aid = parse_id(raw, "/areaId")?;
            let (area_prod, archived): (Uuid, bool) = sqlx::query_as(
                "SELECT product_id, is_archived FROM product_areas WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(aid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
            if area_prod != fa.product_id || archived {
                return Err(conflict());
            }
            aid
        }
        None => fa.area_id,
    };
    let next_parent = match input.parent_id {
        Some(Some(raw)) => Some(parse_id(&raw, "/parentId")?),
        Some(None) => None,
        None => fa.parent_id,
    };
    if next_parent == Some(feature_id) {
        return Err(conflict());
    }
    if let Some(pid) = next_parent {
        let has_children: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM features WHERE org_id=$1 AND parent_id=$2)",
        )
        .bind(caller.org_id)
        .bind(feature_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if has_children {
            return Err(conflict());
        }
        let (p_prod, p_area, p_parent, p_stage): (Uuid, Uuid, Option<Uuid>, String) =
            sqlx::query_as(
                "SELECT product_id, area_id, parent_id, stage FROM features WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(pid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
        if p_prod != fa.product_id
            || p_area != next_area
            || p_parent.is_some()
            || p_stage == "retired"
        {
            return Err(conflict());
        }
    }

    let next_stage = match input.stage.as_deref() {
        Some(st) => {
            if !matches!(st, "planned" | "beta" | "live" | "deprecated" | "retired") {
                return Err(invalid("/stage"));
            }
            st.to_owned()
        }
        None => fa.stage.clone(),
    };
    let next_reason = match input.stage_reason {
        Some(r) => {
            check_len(&r, 1000, "/stageReason")?;
            r.trim().to_owned()
        }
        None => cur_reason,
    };
    let next_effective_on = match input.effective_on {
        Some(inner) => parse_date_opt(inner.as_deref(), "/effectiveOn")?,
        None => cur_eff,
    };
    let next_migration = match input.migration_message {
        Some(m) => {
            check_len(&m, 1000, "/migrationMessage")?;
            m.trim().to_owned()
        }
        None => cur_mig,
    };
    validate_stage_transition(
        &fa.stage,
        &next_stage,
        &next_reason,
        next_effective_on.as_deref(),
        fa.is_product_manager,
    )?;
    if next_stage == "retired" && fa.stage != "retired" {
        validate_retirement(&mut tx, caller.org_id, feature_id).await?;
    }

    if let Some(ref raw_deps) = input.dependency_ids {
        let dep_ids = parse_unique_ids(raw_deps, "/dependencyIds", 100)?;
        validate_dependencies(&mut tx, caller, feature_id, &dep_ids, true).await?;
        sqlx::query("DELETE FROM feature_dependencies WHERE org_id=$1 AND source_feature_id=$2")
            .bind(caller.org_id)
            .bind(feature_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        for dep in dep_ids {
            sqlx::query(
                "INSERT INTO feature_dependencies(id, org_id, source_feature_id, target_feature_id)
                 VALUES($1, $2, $3, $4)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(feature_id)
            .bind(dep)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
    }

    sqlx::query(
        "UPDATE features
         SET name=$3, description=$4, owner_id=$5, area_id=$6, parent_id=$7,
             stage=$8, stage_reason=$9, effective_on=$10::text::date, migration_message=$11,
             version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(feature_id)
    .bind(next_name)
    .bind(next_desc)
    .bind(next_owner)
    .bind(next_area)
    .bind(next_parent)
    .bind(&next_stage)
    .bind(next_reason)
    .bind(next_effective_on)
    .bind(next_migration)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    if next_area != fa.area_id && next_parent.is_none() {
        sqlx::query(
            "UPDATE features SET area_id=$3, version=version+1, updated_at=now()
             WHERE org_id=$1 AND parent_id=$2",
        )
        .bind(caller.org_id)
        .bind(feature_id)
        .bind(next_area)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let result = load_feature_detail(&mut tx, caller, feature_id).await?;
    caller
        .audit(
            &mut tx,
            "work.feature_updated",
            "feature",
            feature_id,
            serde_json::json!({ "stage": next_stage }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
