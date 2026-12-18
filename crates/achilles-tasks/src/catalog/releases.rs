//! Release planning, readiness review tokens, transactional confirmation and immutable snapshots.
pub use super::release_confirm::{confirm_release, review_release};
use super::{
    check_len, item_contributes_to_product, non_empty_trimmed, parse_date_opt, parse_unique_ids,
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
pub struct ListReleasesQuery {
    pub status: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewRelease {
    pub name: String,
    pub owner_id: String,
    pub planned_on: Option<String>,
    #[serde(default)]
    pub notes: String,
    pub item_ids: Vec<String>,
    #[serde(default)]
    pub feature_id: Option<String>,
    #[serde(default)]
    pub corrects_release_id: Option<String>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateRelease {
    pub expected_version: i64,
    pub name: Option<String>,
    pub owner_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>)]
    pub planned_on: Option<Option<String>>,
    pub notes: Option<String>,
    pub item_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewReleaseRequest {
    pub expected_version: i64,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmReleaseRequest {
    pub expected_version: i64,
    pub review_token: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseBlocker {
    pub kind: String,
    pub item_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseReview {
    pub release_id: String,
    pub version: i64,
    pub is_ready: bool,
    pub blockers: Vec<ReleaseBlocker>,
    pub review_token: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSnapshotItem {
    pub item_id: String,
    pub item_key: String,
    pub item_title: String,
    pub item_version: i64,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSnapshotFeature {
    pub feature_id: String,
    pub feature_name: String,
    pub feature_stage: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSnapshotDecision {
    pub decision_id: String,
    pub feature_id: String,
    pub title: String,
    pub reason: String,
    pub actor_id: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSnapshotOpportunity {
    pub opportunity_id: String,
    pub problem: String,
    pub was_resolved: bool,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseSnapshot {
    pub product_name: String,
    pub release_name: String,
    pub lead_id: String,
    pub planned_on: Option<String>,
    pub released_at: String,
    pub notes: String,
    pub release_version: i64,
    pub confirmed_by: String,
    pub items: Vec<ReleaseSnapshotItem>,
    pub features: Vec<ReleaseSnapshotFeature>,
    pub decisions: Vec<ReleaseSnapshotDecision>,
    pub opportunities: Vec<ReleaseSnapshotOpportunity>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseDetail {
    pub id: String,
    pub product_id: String,
    pub name: String,
    pub owner_id: String,
    pub planned_on: Option<String>,
    pub released_at: Option<String>,
    pub notes: String,
    pub status: String,
    pub corrects_release_id: Option<String>,
    pub version: i64,
    pub item_ids: Vec<String>,
    pub feature_ids: Vec<String>,
    pub snapshot: Option<ReleaseSnapshot>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(sqlx::FromRow)]
pub(crate) struct ReleaseRow {
    pub id: Uuid,
    pub product_id: Uuid,
    pub name: String,
    pub owner_id: String,
    pub planned_on: Option<String>,
    pub released_at: Option<String>,
    pub notes: String,
    pub status: String,
    pub corrects_release_id: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

pub(crate) const RELEASE_SELECT: &str = "r.id, r.product_id, r.name, r.owner_id::text, \
    to_char(r.planned_on,'YYYY-MM-DD') AS planned_on, \
    to_char(r.released_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS released_at, \
    r.notes, r.status, r.corrects_release_id::text, r.version, \
    to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
    to_char(r.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at";

pub(crate) struct ReleaseAccess {
    pub product_id: Uuid,
    pub product_name: String,
    pub owner_id: Uuid,
    pub name: String,
    pub planned_on: Option<String>,
    pub notes: String,
    pub status: String,
    pub version: i64,
    pub is_product_manager: bool,
    pub product_archived: bool,
}

pub(crate) async fn load_release_access(
    conn: &mut PgConnection,
    caller: &Caller,
    release_id: Uuid,
    for_update: bool,
) -> Result<ReleaseAccess> {
    let lock = if for_update { " FOR UPDATE OF r" } else { "" };
    let sql = format!(
        "SELECT r.product_id, p.name, r.owner_id, r.name, to_char(r.planned_on,'YYYY-MM-DD'), \
                r.notes, r.status, r.version, (p.owner_id=$2 OR $3), p.is_archived \
         FROM product_releases r \
         JOIN products p ON p.org_id=r.org_id AND p.id=r.product_id \
         WHERE r.org_id=$1 AND r.id=$5 AND {}{lock}",
        access::PRODUCT_READ
    );
    let row: (
        Uuid,
        String,
        Uuid,
        String,
        Option<String>,
        String,
        String,
        i64,
        bool,
        bool,
    ) = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(release_id)
        .fetch_optional(conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    Ok(ReleaseAccess {
        product_id: row.0,
        product_name: row.1,
        owner_id: row.2,
        name: row.3,
        planned_on: row.4,
        notes: row.5,
        status: row.6,
        version: row.7,
        is_product_manager: row.8,
        product_archived: row.9,
    })
}

pub(crate) fn require_release_manage(caller: &Caller, ra: &ReleaseAccess) -> Result<()> {
    if caller.is_guest() || (!ra.is_product_manager && ra.owner_id != caller.user_id) {
        return Err(denied());
    }
    if ra.product_archived {
        return Err(conflict());
    }
    Ok(())
}

pub(crate) async fn hydrate_release(
    conn: &mut PgConnection,
    caller: &Caller,
    row: ReleaseRow,
) -> Result<ReleaseDetail> {
    if row.status == "released" {
        let header: (String, String, String, Option<String>, String, String, i64, String) =
            sqlx::query_as(
                "SELECT product_name, release_name, lead_id::text, \
                        to_char(planned_on,'YYYY-MM-DD'), \
                        to_char(released_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                        notes, release_version, confirmed_by::text \
                 FROM release_snapshots WHERE org_id=$1 AND release_id=$2",
            )
            .bind(caller.org_id)
            .bind(row.id)
            .fetch_one(&mut *conn)
            .await
            .map_err(db)?;
        // Enforce live item ACL when reading frozen snapshot items (P03 & A01).
        let items_sql = format!(
            "SELECT rsi.item_id::text, rsi.item_key, rsi.item_title, rsi.item_version, \
                    rsi.project_id::text, rsi.project_name \
             FROM release_snapshot_items rsi \
             JOIN tasks w ON w.org_id=rsi.org_id AND w.id=rsi.item_id \
             WHERE rsi.org_id=$1 AND rsi.release_id=$5 AND {} \
             ORDER BY rsi.item_id",
            access::item_read()
        );
        let items: Vec<ReleaseSnapshotItem> = sqlx::query_as(AssertSqlSafe(items_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(row.id)
            .fetch_all(&mut *conn)
            .await
            .map_err(db)?;
        let features: Vec<ReleaseSnapshotFeature> = sqlx::query_as(
            "SELECT feature_id::text, feature_name, feature_stage \
             FROM release_snapshot_features \
             WHERE org_id=$1 AND release_id=$2 ORDER BY feature_id",
        )
        .bind(caller.org_id)
        .bind(row.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let decisions: Vec<ReleaseSnapshotDecision> = sqlx::query_as(
            "SELECT decision_id::text, feature_id::text, title, reason, actor_id::text \
             FROM release_snapshot_decisions \
             WHERE org_id=$1 AND release_id=$2 ORDER BY decision_id",
        )
        .bind(caller.org_id)
        .bind(row.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let opportunities: Vec<ReleaseSnapshotOpportunity> = sqlx::query_as(
            "SELECT opportunity_id::text, problem, was_resolved \
             FROM release_snapshot_opportunities \
             WHERE org_id=$1 AND release_id=$2 ORDER BY opportunity_id",
        )
        .bind(caller.org_id)
        .bind(row.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let item_ids = items.iter().map(|i| i.item_id.clone()).collect();
        let feature_ids = features.iter().map(|f| f.feature_id.clone()).collect();
        let snapshot = ReleaseSnapshot {
            product_name: header.0,
            release_name: header.1,
            lead_id: header.2,
            planned_on: header.3,
            released_at: header.4,
            notes: header.5,
            release_version: header.6,
            confirmed_by: header.7,
            items,
            features,
            decisions,
            opportunities,
        };
        return Ok(ReleaseDetail {
            id: row.id.to_string(),
            product_id: row.product_id.to_string(),
            name: row.name,
            owner_id: row.owner_id,
            planned_on: row.planned_on,
            released_at: row.released_at,
            notes: row.notes,
            status: row.status,
            corrects_release_id: row.corrects_release_id,
            version: row.version,
            item_ids,
            feature_ids,
            snapshot: Some(snapshot),
            created_at: row.created_at,
            updated_at: row.updated_at,
        });
    }

    let items_sql = format!(
        "SELECT ri.item_id::text FROM release_items ri \
         JOIN tasks w ON w.org_id=ri.org_id AND w.id=ri.item_id \
         WHERE ri.org_id=$1 AND ri.release_id=$5 AND {} ORDER BY ri.item_id",
        access::item_read()
    );
    let item_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(items_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(row.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    let feat_sql = format!(
        "SELECT DISTINCT f.id::text FROM release_items ri \
         JOIN tasks w ON w.org_id=ri.org_id AND w.id=ri.item_id \
         JOIN work_features wf ON wf.org_id=ri.org_id AND wf.item_id=ri.item_id \
         JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id \
         WHERE ri.org_id=$1 AND ri.release_id=$5 AND f.product_id=$6 AND {} \
         ORDER BY f.id::text",
        access::item_read()
    );
    let feature_ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(feat_sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(row.id)
        .bind(row.product_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
    Ok(ReleaseDetail {
        id: row.id.to_string(),
        product_id: row.product_id.to_string(),
        name: row.name,
        owner_id: row.owner_id,
        planned_on: row.planned_on,
        released_at: row.released_at,
        notes: row.notes,
        status: row.status,
        corrects_release_id: row.corrects_release_id,
        version: row.version,
        item_ids,
        feature_ids,
        snapshot: None,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

async fn validate_plan_items(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
    item_ids: &[Uuid],
    required_feature_id: Option<Uuid>,
) -> Result<()> {
    for &item_id in item_ids {
        access::item(&mut *conn, caller, item_id, false).await?;
        let (type_key, proj_state): (String, String) = sqlx::query_as(
            "SELECT w.type_key, COALESCE(p.state, 'active') \
             FROM tasks w \
             LEFT JOIN task_projects p ON p.org_id=w.org_id AND p.id=w.project_id \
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
        if !item_contributes_to_product(&mut *conn, caller.org_id, product_id, item_id).await? {
            return Err(conflict());
        }
    }
    if let Some(fid) = required_feature_id {
        let f_prod: Option<Uuid> =
            sqlx::query_scalar("SELECT product_id FROM features WHERE org_id=$1 AND id=$2")
                .bind(caller.org_id)
                .bind(fid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?;
        if f_prod != Some(product_id) {
            return Err(missing());
        }
        let mut matched = false;
        for &item_id in item_ids {
            let hit: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                    SELECT 1 FROM work_features wf
                    JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id
                    WHERE wf.org_id=$1 AND wf.item_id=$2 AND (f.id=$3 OR f.parent_id=$3)
                )",
            )
            .bind(caller.org_id)
            .bind(item_id)
            .bind(fid)
            .fetch_one(&mut *conn)
            .await
            .map_err(db)?;
            if hit {
                matched = true;
                break;
            }
        }
        if !matched {
            return Err(conflict());
        }
    }
    Ok(())
}

pub async fn list_releases(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    query: ListReleasesQuery,
) -> Result<Page<ReleaseDetail>> {
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (cursor, limit) = page.bounds()?;
    if let Some(ref st) = query.status
        && !matches!(st.as_str(), "planned" | "released")
    {
        return Err(invalid("status"));
    }
    let mut tx = begin(pool, caller, false).await?;
    access::product(&mut tx, caller, product_id, false).await?;
    let sql = format!(
        "SELECT {RELEASE_SELECT} FROM product_releases r
         WHERE r.org_id=$1 AND r.product_id=$2
           AND ($3::text IS NULL OR r.status=$3)
           AND r.id>$4
         ORDER BY r.id LIMIT $5"
    );
    let rows: Vec<ReleaseRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(product_id)
        .bind(query.status)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(hydrate_release(&mut tx, caller, row).await?);
    }
    Ok(Page::new(out, limit, |r| r.id.clone()))
}

pub async fn get_release(
    pool: &PgPool,
    caller: &Caller,
    release_id: Uuid,
) -> Result<ReleaseDetail> {
    let mut tx = begin(pool, caller, false).await?;
    let sql = format!(
        "SELECT {RELEASE_SELECT} FROM product_releases r
         JOIN products p ON p.org_id=r.org_id AND p.id=r.product_id
         WHERE r.org_id=$1 AND r.id=$5 AND {}",
        access::PRODUCT_READ
    );
    let row: ReleaseRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(release_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    hydrate_release(&mut tx, caller, row).await
}

pub async fn create_release(
    pool: &PgPool,
    caller: &Caller,
    product_id: Uuid,
    key: &str,
    input: NewRelease,
) -> Result<ReleaseDetail> {
    let mut tx = begin(pool, caller, true).await?;
    access::product(&mut tx, caller, product_id, true).await?;
    let route = format!("/products/{product_id}/releases");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ReleaseDetail>(&mut tx).await? {
        return Ok(saved);
    }
    let name = non_empty_trimmed(&input.name, 120, "/name")?;
    check_len(&input.notes, 4000, "/notes")?;
    let owner_id = parse_id(&input.owner_id, "/ownerId")?;
    require_active_internal(&mut tx, caller.org_id, owner_id, "/ownerId").await?;
    let planned_on = parse_date_opt(input.planned_on.as_deref(), "/plannedOn")?;
    let corrects_id = input
        .corrects_release_id
        .as_deref()
        .map(|s| parse_id(s, "/correctsReleaseId"))
        .transpose()?;
    if let Some(cid) = corrects_id {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM product_releases WHERE org_id=$1 AND product_id=$2 AND id=$3 AND status='released')",
        )
        .bind(caller.org_id)
        .bind(product_id)
        .bind(cid)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if !exists {
            return Err(missing());
        }
    }
    let req_feature = input
        .feature_id
        .as_deref()
        .map(|s| parse_id(s, "/featureId"))
        .transpose()?;
    let item_ids = parse_unique_ids(&input.item_ids, "/itemIds", 500)?;
    validate_plan_items(&mut tx, caller, product_id, &item_ids, req_feature).await?;

    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO product_releases(id, org_id, product_id, name, owner_id, planned_on, notes, status, corrects_release_id)
         VALUES($1, $2, $3, $4, $5, $6::text::date, $7, 'planned', $8)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(product_id)
    .bind(name)
    .bind(owner_id)
    .bind(planned_on)
    .bind(input.notes.trim())
    .bind(corrects_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    for item_id in item_ids {
        sqlx::query(
            "INSERT INTO release_items(id, org_id, release_id, item_id) VALUES($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(id)
        .bind(item_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }
    let sql =
        format!("SELECT {RELEASE_SELECT} FROM product_releases r WHERE r.org_id=$1 AND r.id=$2");
    let row: ReleaseRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = hydrate_release(&mut tx, caller, row).await?;
    caller
        .audit(
            &mut tx,
            "work.release_planned",
            "release",
            id,
            serde_json::json!({ "productId": product_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn update_release(
    pool: &PgPool,
    caller: &Caller,
    release_id: Uuid,
    input: UpdateRelease,
) -> Result<ReleaseDetail> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let ra = load_release_access(&mut tx, caller, release_id, true).await?;
    require_release_manage(caller, &ra)?;
    if ra.status != "planned" || ra.version != input.expected_version {
        return Err(conflict());
    }
    let next_name = match input.name.as_deref() {
        Some(raw) => non_empty_trimmed(raw, 120, "/name")?,
        None => ra.name.clone(),
    };
    let next_owner = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => ra.owner_id,
    };
    let next_planned_on = match input.planned_on {
        Some(inner) => parse_date_opt(inner.as_deref(), "/plannedOn")?,
        None => ra.planned_on.clone(),
    };
    let next_notes = match input.notes {
        Some(raw) => {
            check_len(&raw, 4000, "/notes")?;
            raw.trim().to_owned()
        }
        None => ra.notes.clone(),
    };
    if let Some(ref raw_items) = input.item_ids {
        let hidden_sql = format!(
            "SELECT EXISTS(
                SELECT 1 FROM release_items ri
                JOIN tasks w ON w.org_id=ri.org_id AND w.id=ri.item_id
                WHERE ri.org_id=$1 AND ri.release_id=$5 AND NOT ({})
            )",
            access::item_read()
        );
        let has_hidden: bool = sqlx::query_scalar(AssertSqlSafe(hidden_sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(release_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
        if has_hidden {
            return Err(conflict());
        }
        let item_ids = parse_unique_ids(raw_items, "/itemIds", 500)?;
        validate_plan_items(&mut tx, caller, ra.product_id, &item_ids, None).await?;
        sqlx::query("DELETE FROM release_items WHERE org_id=$1 AND release_id=$2")
            .bind(caller.org_id)
            .bind(release_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        for item_id in item_ids {
            sqlx::query(
                "INSERT INTO release_items(id, org_id, release_id, item_id) VALUES($1, $2, $3, $4)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(release_id)
            .bind(item_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
    }
    sqlx::query(
        "UPDATE product_releases
         SET name=$3, owner_id=$4, planned_on=$5::text::date, notes=$6,
             version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(release_id)
    .bind(next_name)
    .bind(next_owner)
    .bind(next_planned_on)
    .bind(next_notes)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let sql =
        format!("SELECT {RELEASE_SELECT} FROM product_releases r WHERE r.org_id=$1 AND r.id=$2");
    let row: ReleaseRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(release_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = hydrate_release(&mut tx, caller, row).await?;
    caller
        .audit(
            &mut tx,
            "work.release_updated",
            "release",
            release_id,
            serde_json::json!({ "version": result.version }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
