//! Product feedback submissions route directly to Product Discovery, never to approval queues.
use super::{
    next_key,
    requests::{NewServiceRequest, WorkRequest, can_read_request, fetch_raw, fetch_steps, hydrate},
    validate_priority, validate_text,
};
use crate::catalog::{
    can_read_product,
    opportunities::{NewOpportunity, create_opportunity_in_tx},
    opportunity_evidence::{NewOpportunityEvidence, add_evidence_in_tx},
    require_product_contribute,
};
use crate::{
    Caller, Result, begin, conflict, db, denied, invalid, missing, parse_id, receipt::Receipt,
};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

fn answer_product_id(answers: &Value) -> Result<Uuid> {
    let raw = answers
        .get("productId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("/answers/productId"))?;
    parse_id(raw, "/answers/productId")
}

fn answer_opportunity_id(answers: &Value) -> Result<Option<Uuid>> {
    match answers.get("opportunityId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) if raw.trim().is_empty() => Ok(None),
        Some(Value::String(raw)) => parse_id(raw, "/answers/opportunityId").map(Some),
        Some(_) => Err(invalid("/answers/opportunityId")),
    }
}

fn evidence_source_kind(raw: Option<&str>) -> &'static str {
    match raw {
        Some("chat") => "chat",
        Some("mail") => "mail",
        Some("meeting") => "meeting",
        Some("docs") => "doc",
        _ => "manual",
    }
}

/// Removes product metadata from a feedback request when the viewer can no longer read that product.
pub(crate) async fn redact_answers(
    conn: &mut PgConnection,
    caller: &Caller,
    answers: Value,
) -> Result<Value> {
    let Some(object) = answers.as_object() else {
        return Ok(answers);
    };
    let Some(raw) = object.get("productId").and_then(Value::as_str) else {
        return Ok(answers);
    };
    let Ok(product_id) = Uuid::parse_str(raw) else {
        return Ok(answers);
    };
    if can_read_product(&mut *conn, caller, product_id).await? {
        return Ok(answers);
    }
    let mut redacted = object.clone();
    redacted.remove("productId");
    redacted.remove("productName");
    redacted.remove("opportunityId");
    Ok(Value::Object(redacted))
}

pub(crate) async fn create_product_feedback(
    pool: &PgPool,
    caller: &Caller,
    route: &str,
    key: &str,
    input: NewServiceRequest,
) -> Result<WorkRequest> {
    let mut tx = begin(pool, caller, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }
    let receipt = Receipt::new(caller, route, key, &input)?;
    let answers = input
        .answers
        .clone()
        .unwrap_or_else(|| serde_json::json!({}));
    if !answers.is_object() {
        return Err(invalid("/answers"));
    }
    let product_id = answer_product_id(&answers)?;
    require_product_contribute(&mut tx, caller, product_id).await?;
    if let Some(saved) = receipt.replay::<WorkRequest>(&mut tx).await? {
        let saved_id = parse_id(&saved.id, "id")?;
        let row = fetch_raw(&mut tx, caller.org_id, saved_id).await?;
        let steps = fetch_steps(&mut tx, caller.org_id, saved_id).await?;
        if !can_read_request(&mut tx, caller, &row, &steps).await? {
            return Err(missing());
        }
        return Ok(saved.redact_against(hydrate(&mut tx, caller, row, steps).await?));
    }

    let form_version = input.form_version.unwrap_or(1);
    if form_version < 1 {
        return Err(invalid("/formVersion"));
    }
    let title = validate_text(&input.title, "/title", 1, 160)?;
    let description = input.description.unwrap_or_default();
    if description.chars().count() > 4000 {
        return Err(invalid("/description"));
    }
    let priority = match input.priority.as_deref() {
        Some(p) => validate_priority(p, "/priority")?,
        None => "medium".to_owned(),
    };
    if let Some(ref sk) = input.source_kind
        && !matches!(
            sk.as_str(),
            "work" | "chat" | "meeting" | "docs" | "mail" | "form"
        )
    {
        return Err(invalid("/sourceKind"));
    }
    let source_id = input
        .source_id
        .as_deref()
        .map(|s| validate_text(s, "/sourceId", 1, 160))
        .transpose()?;
    if input.source_kind.is_some() != source_id.is_some() {
        return Err(invalid("/sourceId"));
    }
    if input.project_id.is_some() {
        return Err(invalid("/projectId"));
    }
    if input.destination_team_id.is_some() {
        return Err(invalid("/destinationTeamId"));
    }
    if input
        .approvers
        .as_ref()
        .is_some_and(|steps| !steps.is_empty())
    {
        return Err(invalid("/approvers"));
    }

    let id = Uuid::now_v7();
    let request_number = next_key(&mut tx, caller.org_id, "REQ").await?;
    sqlx::query(
        "INSERT INTO work_requests(
            id, org_id, request_number, service_id, form_version, title, description,
            reporter_id, project_id, destination_team_id, priority, answers,
            source_kind, source_id, decision_status, fulfillment_mode, fulfillment_status
        ) VALUES ($1, $2, $3, 'product_feedback', $4, $5, $6, $7, NULL, NULL, $8, $9, $10, $11,
                  'approved', 'none', 'resolved')",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(&request_number)
    .bind(form_version)
    .bind(&title)
    .bind(&description)
    .bind(caller.user_id)
    .bind(&priority)
    .bind(&answers)
    .bind(&input.source_kind)
    .bind(&source_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let source_summary = match (&input.source_kind, &source_id) {
        (Some(kind), Some(sid)) => format!("Requests {request_number} · {kind} {sid}"),
        _ => format!("Requests {request_number}"),
    };
    let explicit_opportunity = answer_opportunity_id(&answers)?;
    let opportunity_id = match explicit_opportunity {
        Some(opportunity_id) => {
            let owner_product: Option<Uuid> = sqlx::query_scalar(
                "SELECT product_id FROM opportunities WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(opportunity_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?;
            if owner_product != Some(product_id) {
                return Err(missing());
            }
            opportunity_id
        }
        None => {
            let created = create_opportunity_in_tx(
                &mut tx,
                caller,
                product_id,
                NewOpportunity {
                    problem: title.clone(),
                    evidence_context: description.trim().to_owned(),
                    source_summary,
                    owner_id: None,
                    priority: priority.clone(),
                    horizon: "next".to_owned(),
                    rank: 0,
                    feature_ids: Vec::new(),
                    project_ids: Vec::new(),
                    required_item_ids: Vec::new(),
                    source_release_id: None,
                    ensure_direct_product_links: false,
                },
            )
            .await?;
            parse_id(&created.id, "id")?
        }
    };

    let summary_source = if description.trim().is_empty() {
        title.clone()
    } else {
        description.trim().to_owned()
    };
    let evidence_summary: String = summary_source.chars().take(2000).collect();
    let evidence_source_id = source_id.clone().unwrap_or_else(|| id.to_string());
    add_evidence_in_tx(
        &mut tx,
        caller,
        product_id,
        opportunity_id,
        NewOpportunityEvidence {
            source_kind: evidence_source_kind(input.source_kind.as_deref()).to_owned(),
            source_id: Some(evidence_source_id),
            source_module: Some("requests".to_owned()),
            resource_type: Some("work_request".to_owned()),
            resource_id: Some(id.to_string()),
            part_type: None,
            part_id: None,
            revision_id: None,
            sender_label: request_number.clone(),
            summary: evidence_summary,
        },
    )
    .await?;

    let row = fetch_raw(&mut tx, caller.org_id, id).await?;
    let steps = fetch_steps(&mut tx, caller.org_id, id).await?;
    let result = hydrate(&mut tx, caller, row, steps).await?;
    caller
        .audit(
            &mut tx,
            "work.request_created",
            "work_request",
            id,
            serde_json::json!({
                "serviceId": "product_feedback",
                "opportunityId": opportunity_id.to_string(),
            }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
