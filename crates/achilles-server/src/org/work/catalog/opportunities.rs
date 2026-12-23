//! Product discovery opportunity and evidence endpoints.
use super::super::{OrgCaller, OrgState, request_key};
use super::{parse_bool, parse_page_query, parse_u32, query_pairs};
use achilles_tasks::{
    Page, PageQuery, Result,
    catalog::opportunities::{
        self, ListOpportunitiesQuery, NewOpportunity, NewOpportunityEvidence, Opportunity,
        OpportunityEvidence, UpdateOpportunity,
    },
    invalid, parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, Uri},
    routing::get,
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_opportunities,
        create_opportunity,
        get_opportunity,
        update_opportunity,
        list_evidence,
        add_evidence
    ),
    components(schemas(
        NewOpportunity,
        UpdateOpportunity,
        NewOpportunityEvidence,
        Opportunity,
        OpportunityEvidence,
        Page<Opportunity>,
        Page<OpportunityEvidence>
    ))
)]
pub(super) struct OpportunityDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/products/{productId}/opportunities",
            get(list_opportunities).post(create_opportunity),
        )
        .route(
            "/v1/opportunities/{opportunityId}",
            get(get_opportunity).patch(update_opportunity),
        )
        .route(
            "/v1/opportunities/{opportunityId}/evidence",
            get(list_evidence).post(add_evidence),
        )
}

#[utoipa::path(
    get,
    path = "/v1/products/{productId}/opportunities",
    params(("productId" = String, Path), ListOpportunitiesQuery),
    responses((status = 200, body = Page<Opportunity>))
)]
async fn list_opportunities(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<Opportunity>>> {
    let mut query = ListOpportunitiesQuery::default();
    for (k, v) in query_pairs(&uri)? {
        match k.as_str() {
            "stage" => query.stage = Some(v),
            "horizon" => query.horizon = Some(v),
            "featureId" => query.feature_id = Some(v),
            "includeArchived" => query.include_archived = Some(parse_bool(&v, "includeArchived")?),
            "limit" => query.limit = Some(parse_u32(&v, "limit")?),
            "cursor" => query.cursor = Some(v),
            other => return Err(invalid(other)),
        }
    }
    Ok(Json(
        opportunities::list_opportunities(s.pool(), &c, parse_id(&id, "productId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/products/{productId}/opportunities",
    params(("productId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewOpportunity,
    responses((status = 201, body = Opportunity))
)]
async fn create_opportunity(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewOpportunity>,
) -> Result<(StatusCode, Json<Opportunity>)> {
    let opp = opportunities::create_opportunity(
        s.pool(),
        &c,
        parse_id(&id, "productId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(opp)))
}

#[utoipa::path(
    get,
    path = "/v1/opportunities/{opportunityId}",
    params(("opportunityId" = String, Path)),
    responses((status = 200, body = Opportunity))
)]
async fn get_opportunity(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
) -> Result<Json<Opportunity>> {
    Ok(Json(
        opportunities::get_opportunity(s.pool(), &c, parse_id(&id, "opportunityId")?).await?,
    ))
}

#[utoipa::path(
    patch,
    path = "/v1/opportunities/{opportunityId}",
    params(("opportunityId" = String, Path)),
    request_body = UpdateOpportunity,
    responses((status = 200, body = Opportunity))
)]
async fn update_opportunity(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    Json(input): Json<UpdateOpportunity>,
) -> Result<Json<Opportunity>> {
    Ok(Json(
        opportunities::update_opportunity(s.pool(), &c, parse_id(&id, "opportunityId")?, input)
            .await?,
    ))
}

#[utoipa::path(
    get,
    path = "/v1/opportunities/{opportunityId}/evidence",
    params(("opportunityId" = String, Path), PageQuery),
    responses((status = 200, body = Page<OpportunityEvidence>))
)]
async fn list_evidence(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<OpportunityEvidence>>> {
    let query = parse_page_query(&uri)?;
    Ok(Json(
        opportunities::list_evidence(s.pool(), &c, parse_id(&id, "opportunityId")?, query).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/opportunities/{opportunityId}/evidence",
    params(("opportunityId" = String, Path), ("Idempotency-Key" = String, Header)),
    request_body = NewOpportunityEvidence,
    responses((status = 201, body = OpportunityEvidence))
)]
async fn add_evidence(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<NewOpportunityEvidence>,
) -> Result<(StatusCode, Json<OpportunityEvidence>)> {
    let ev = opportunities::add_evidence(
        s.pool(),
        &c,
        parse_id(&id, "opportunityId")?,
        request_key(&headers)?,
        input,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(ev)))
}
