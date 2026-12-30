//! Feature document references and logically superseding architectural/product decisions.
use super::{
    check_len,
    features::{load_feature_access, require_feature_edit},
    non_empty_trimmed,
};
use crate::{Caller, Page, PageQuery, Result, begin, db, missing, parse_id, receipt::Receipt};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewFeatureDocument {
    pub source_id: String,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewFeatureDecision {
    pub title: String,
    pub reason: String,
    pub supersedes_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FeatureDocument {
    pub id: String,
    pub feature_id: String,
    pub source_id: String,
    pub revision: String,
    pub title: String,
    pub created_by: String,
    pub created_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FeatureDecision {
    pub id: String,
    pub feature_id: String,
    pub title: String,
    pub reason: String,
    pub supersedes_id: Option<String>,
    pub is_superseded: bool,
    pub actor_id: String,
    pub created_at: String,
}

pub(crate) const DOC_FIELDS: &str = "id::text, feature_id::text, source_id::text, revision, title, created_by::text, \
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at";

pub(crate) const DECISION_FIELDS: &str = "d.id::text, d.feature_id::text, d.title, d.reason, d.supersedes_id::text, \
    EXISTS(SELECT 1 FROM feature_decisions s WHERE s.org_id=d.org_id AND s.supersedes_id=d.id) AS is_superseded, \
    d.actor_id::text, \
    to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at";

pub async fn list_document_batch(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
    after_id: Uuid,
    batch_limit: i64,
) -> Result<Vec<FeatureDocument>> {
    let mut tx = begin(pool, caller, false).await?;
    let _ = load_feature_access(&mut tx, caller, feature_id, false).await?;
    let sql = format!(
        "SELECT {DOC_FIELDS} FROM feature_documents
         WHERE org_id=$1 AND feature_id=$2 AND id>$3 ORDER BY id LIMIT $4"
    );
    sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(feature_id)
        .bind(after_id)
        .bind(batch_limit)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)
}

/// Checks that the caller can add documents to this feature before source ACL resolution.
pub async fn check_feature_document_add(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
) -> Result<()> {
    let mut tx = begin(pool, caller, false).await?;
    let fa = load_feature_access(&mut tx, caller, feature_id, false).await?;
    require_feature_edit(caller, &fa)
}

pub async fn add_document(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
    key: &str,
    input: NewFeatureDocument,
    live_title: &str,
) -> Result<FeatureDocument> {
    let mut tx = begin(pool, caller, true).await?;
    let fa = load_feature_access(&mut tx, caller, feature_id, false).await?;
    require_feature_edit(caller, &fa)?;
    let route = format!("/features/{feature_id}/documents");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<FeatureDocument>(&mut tx).await? {
        return Ok(saved);
    }
    let source_id = parse_id(&input.source_id, "/sourceId")?;
    check_len(&input.revision, 120, "/revision")?;
    check_len(&input.title, 200, "/title")?;
    let stored_title: String = live_title.trim().chars().take(200).collect();
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO feature_documents(id, org_id, feature_id, source_id, revision, title, created_by)
         VALUES($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(feature_id)
    .bind(source_id)
    .bind(input.revision.trim())
    .bind(stored_title)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let sql = format!("SELECT {DOC_FIELDS} FROM feature_documents WHERE org_id=$1 AND id=$2");
    let result: FeatureDocument = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    caller
        .audit(
            &mut tx,
            "work.feature_document_added",
            "feature_document",
            id,
            serde_json::json!({ "featureId": feature_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn list_decisions(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
    page: PageQuery,
) -> Result<Page<FeatureDecision>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = load_feature_access(&mut tx, caller, feature_id, false).await?;
    let sql = format!(
        "SELECT {DECISION_FIELDS} FROM feature_decisions d
         WHERE d.org_id=$1 AND d.feature_id=$2 AND d.id>$3 ORDER BY d.id LIMIT $4"
    );
    let rows: Vec<FeatureDecision> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(feature_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(rows, limit, |d| d.id.clone()))
}

pub async fn add_decision(
    pool: &PgPool,
    caller: &Caller,
    feature_id: Uuid,
    key: &str,
    input: NewFeatureDecision,
) -> Result<FeatureDecision> {
    let mut tx = begin(pool, caller, true).await?;
    let fa = load_feature_access(&mut tx, caller, feature_id, false).await?;
    require_feature_edit(caller, &fa)?;
    let route = format!("/features/{feature_id}/decisions");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<FeatureDecision>(&mut tx).await? {
        return Ok(saved);
    }
    let title = non_empty_trimmed(&input.title, 200, "/title")?;
    let reason = non_empty_trimmed(&input.reason, 4000, "/reason")?;
    let supersedes_id = input
        .supersedes_id
        .as_deref()
        .map(|s| parse_id(s, "/supersedesId"))
        .transpose()?;
    if let Some(sid) = supersedes_id {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM feature_decisions WHERE org_id=$1 AND feature_id=$2 AND id=$3)",
        )
        .bind(caller.org_id)
        .bind(feature_id)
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
        "INSERT INTO feature_decisions(id, org_id, feature_id, title, reason, supersedes_id, actor_id)
         VALUES($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(feature_id)
    .bind(title)
    .bind(reason)
    .bind(supersedes_id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let sql =
        format!("SELECT {DECISION_FIELDS} FROM feature_decisions d WHERE d.org_id=$1 AND d.id=$2");
    let result: FeatureDecision = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    caller
        .audit(
            &mut tx,
            "work.feature_decision_recorded",
            "feature_decision",
            id,
            serde_json::json!({ "featureId": feature_id.to_string() }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
