//! Opportunity evidence signals with source-kind/source-id deduplication.
use super::{check_len, non_empty_trimmed, require_product_contribute};
use crate::{
    Caller, Page, PageQuery, Result, access, begin, db, invalid, missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewOpportunityEvidence {
    pub source_kind: String,
    pub source_id: Option<String>,
    pub source_module: Option<String>,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub part_type: Option<String>,
    pub part_id: Option<String>,
    pub revision_id: Option<String>,
    #[serde(default)]
    pub sender_label: String,
    pub summary: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct OpportunityEvidence {
    pub id: String,
    pub opportunity_id: String,
    pub product_id: String,
    pub source_kind: String,
    pub source_id: String,
    pub source_module: Option<String>,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub part_type: Option<String>,
    pub part_id: Option<String>,
    pub revision_id: Option<String>,
    pub sender_label: String,
    pub summary: String,
    pub actor_id: String,
    pub recorded_at: String,
}

const EVIDENCE_FIELDS: &str = "id::text, opportunity_id::text, product_id::text, source_kind, \
    source_id, source_module, resource_type, resource_id::text, part_type, part_id, revision_id, \
    sender_label, summary, actor_id::text, \
    to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recorded_at";

pub async fn list_evidence(
    pool: &PgPool,
    caller: &Caller,
    opportunity_id: Uuid,
    page: PageQuery,
) -> Result<Page<OpportunityEvidence>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let product_id: Uuid =
        sqlx::query_scalar("SELECT product_id FROM opportunities WHERE org_id=$1 AND id=$2")
            .bind(caller.org_id)
            .bind(opportunity_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
    access::product(&mut tx, caller, product_id, false).await?;
    let sql = format!(
        "SELECT {EVIDENCE_FIELDS} FROM opportunity_evidence
         WHERE org_id=$1 AND opportunity_id=$2 AND id>$3 ORDER BY id LIMIT $4"
    );
    let rows: Vec<OpportunityEvidence> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(opportunity_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Page::new(rows, limit, |e| e.id.clone()))
}

pub async fn add_evidence(
    pool: &PgPool,
    caller: &Caller,
    opportunity_id: Uuid,
    key: &str,
    input: NewOpportunityEvidence,
) -> Result<OpportunityEvidence> {
    let mut tx = begin(pool, caller, true).await?;
    let product_id: Uuid =
        sqlx::query_scalar("SELECT product_id FROM opportunities WHERE org_id=$1 AND id=$2")
            .bind(caller.org_id)
            .bind(opportunity_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;
    require_product_contribute(&mut tx, caller, product_id).await?;
    let route = format!("/opportunities/{opportunity_id}/evidence");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<OpportunityEvidence>(&mut tx).await? {
        return Ok(saved);
    }
    let result = add_evidence_in_tx(&mut tx, caller, product_id, opportunity_id, input).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Records one opportunity evidence signal inside an existing org write transaction.
pub(crate) async fn add_evidence_in_tx(
    conn: &mut PgConnection,
    caller: &Caller,
    product_id: Uuid,
    opportunity_id: Uuid,
    input: NewOpportunityEvidence,
) -> Result<OpportunityEvidence> {
    if !matches!(
        input.source_kind.as_str(),
        "manual" | "chat" | "mail" | "meeting" | "doc" | "wiki" | "base" | "support"
    ) {
        return Err(invalid("/sourceKind"));
    }
    let summary = non_empty_trimmed(&input.summary, 2000, "/summary")?;
    check_len(&input.sender_label, 200, "/senderLabel")?;
    if input.part_type.is_some() != input.part_id.is_some() {
        return Err(invalid("/partType"));
    }
    let resource_id = input
        .resource_id
        .as_deref()
        .map(|s| parse_id(s, "/resourceId"))
        .transpose()?;
    let source_id = match input
        .source_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(sid) => {
            check_len(sid, 128, "/sourceId")?;
            sid.to_owned()
        }
        None if input.source_kind == "manual" => Uuid::now_v7().to_string(),
        None => return Err(invalid("/sourceId")),
    };
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO opportunity_evidence(
            id, org_id, product_id, opportunity_id, source_kind, source_id,
            source_module, resource_type, resource_id, part_type, part_id, revision_id,
            sender_label, summary, actor_id
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(product_id)
    .bind(opportunity_id)
    .bind(&input.source_kind)
    .bind(source_id)
    .bind(input.source_module)
    .bind(input.resource_type)
    .bind(resource_id)
    .bind(input.part_type)
    .bind(input.part_id)
    .bind(input.revision_id)
    .bind(input.sender_label.trim())
    .bind(summary)
    .bind(caller.user_id)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    let sql =
        format!("SELECT {EVIDENCE_FIELDS} FROM opportunity_evidence WHERE org_id=$1 AND id=$2");
    let result: OpportunityEvidence = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(db)?;
    caller
        .audit(
            &mut *conn,
            "work.opportunity_evidence_added",
            "opportunity_evidence",
            id,
            serde_json::json!({ "opportunityId": opportunity_id.to_string() }),
        )
        .await?;
    Ok(result)
}
